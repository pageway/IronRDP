#![cfg(target_arch = "wasm32")]

use futures_util::future::{Either, select};
use iron_remote_desktop::{IronError as _, Session as _};
use ironrdp::connector::connection_activation::ConnectionActivationFactory;
use ironrdp::pdu::fast_path::{EncryptionFlags, FastPathHeader, FastPathUpdatePdu, Fragmentation, UpdateCode};
use ironrdp::pdu::gcc::{Monitor, MonitorFlags, RdpVersion};
use ironrdp::pdu::mcs::{DisconnectProviderUltimatum, DisconnectReason, McsMessage, SendDataIndication};
use ironrdp::pdu::pointer::{ColorPointerAttribute, Point16};
use ironrdp::pdu::rdp::capability_sets::{DemandActive, InputFlags, ServerDemandActive};
use ironrdp::pdu::rdp::finalization_messages::{FontPdu, MonitorLayoutPdu};
use ironrdp::pdu::rdp::headers::{
    CompressionFlags, ServerDeactivateAll, ShareControlHeader, ShareControlPdu, ShareDataHeader, ShareDataPdu,
    StreamPriority,
};
use ironrdp::pdu::x224::X224;
use wasm_bindgen_test::wasm_bindgen_test;

use super::*;

const USER_CHANNEL_ID: u16 = 1002;
const IO_CHANNEL_ID: u16 = 1003;
const SHARE_ID: u32 = 0x0001_0000;

struct RestoreCanvasContext(js_sys::Function);

impl Drop for RestoreCanvasContext {
    fn drop(&mut self) {
        self.0.call0(&JsValue::NULL).expect("restore canvas context");
    }
}

fn monitor(left: i32, top: i32, right: i32, bottom: i32, flags: u32) -> Monitor {
    Monitor {
        left,
        top,
        right,
        bottom,
        flags: MonitorFlags::from_bits_retain(flags),
    }
}

/// A canvas shown in 800 CSS pixels, whatever the pixel size of the desktop it holds.
fn browser_fixture() -> (JsValue, RestoreCanvasContext) {
    let fixture = js_sys::Function::new_no_args(
        r#"
        const previousContext = globalThis.CanvasRenderingContext2D;
        globalThis.CanvasRenderingContext2D = class {};
        const socket = {
            readyState: 1,
            listeners: new Map(),
            addEventListener(type, listener) { this.listeners.set(type, listener); },
            removeEventListener() {},
            close() {},
            dispatchEvent() {},
            emit(data) { this.listeners.get("message")({ data }); },
        };
        return {
            socket,
            canvas: {
                getContext() { return new CanvasRenderingContext2D(); },
                getBoundingClientRect() { return { width: 800 }; },
            },
            restore() {
                if (previousContext === undefined) delete globalThis.CanvasRenderingContext2D;
                else globalThis.CanvasRenderingContext2D = previousContext;
            },
        };
        "#,
    )
    .call0(&JsValue::NULL)
    .expect("create browser fixture");
    let restore = RestoreCanvasContext(
        js_sys::Reflect::get(&fixture, &JsValue::from_str("restore"))
            .expect("read browser fixture")
            .unchecked_into(),
    );
    (fixture, restore)
}

fn server_bytes(user_data: Vec<u8>) -> Vec<u8> {
    let indication = SendDataIndication {
        initiator_id: USER_CHANNEL_ID,
        channel_id: IO_CHANNEL_ID,
        user_data: user_data.into(),
    };
    ironrdp_core::encode_vec(&X224(indication)).expect("encode server frame")
}

fn server_frame(pdu: ShareControlPdu) -> Vec<u8> {
    let control = ShareControlHeader {
        share_id: SHARE_ID,
        pdu_source: USER_CHANNEL_ID,
        share_control_pdu: pdu,
    };
    server_bytes(ironrdp_core::encode_vec(&control).expect("encode share control"))
}

fn server_pointer(color: ColorPointerAttribute<'_>) -> Vec<u8> {
    // oracle: spec MS-RDPBCGR §2.2.9.1.2.1 puts a color pointer update behind a FastPath output header,
    // and a FastPath output frame has no X.224 or MCS wrapper.
    let update = ironrdp_core::encode_vec(&FastPathUpdatePdu {
        fragmentation: Fragmentation::Single,
        update_code: UpdateCode::ColorPointer,
        compression_flags: None,
        compression_type: None,
        data: &ironrdp_core::encode_vec(&color).expect("encode color pointer"),
    })
    .expect("encode fast-path update");
    let mut frame = ironrdp_core::encode_vec(&FastPathHeader::new(EncryptionFlags::empty(), update.len()))
        .expect("encode fast-path header");
    frame.extend_from_slice(&update);
    frame
}

fn server_data(pdu: ShareDataPdu) -> Vec<u8> {
    server_frame(ShareControlPdu::Data(ShareDataHeader {
        share_data_pdu: pdu,
        stream_priority: StreamPriority::Medium,
        compression_flags: CompressionFlags::empty(),
        compression_type: CompressionType::K8,
    }))
}

#[wasm_bindgen_test]
async fn callback_receives_initial_changed_and_reactivated_layouts() {
    // oracle: reference crates/ironrdp-client/src/rdp.rs forwards layouts at these three session events.
    // oracle: spec MS-RDPBCGR §2.2.1.3.6.1 defines the coordinate order and flags.
    // oracle: regression #217 preserves unknown flag bits.
    // oracle: reference crates/ironrdp-client/src/rdp.rs seeds the session's framed reader with the connection's leftover.
    let (fixture, _restore) = browser_fixture();
    let get = |name| js_sys::Reflect::get(&fixture, &JsValue::from_str(name)).expect("read browser fixture");
    let socket = get("socket");
    let canvas: HtmlCanvasElement = get("canvas").unchecked_into();
    let websocket =
        WebSocket::try_from(socket.clone().unchecked_into::<web_sys::WebSocket>()).expect("create WebSocket adapter");
    let (reader, _writer) = futures_util::AsyncReadExt::split(websocket);
    let emit: js_sys::Function = js_sys::Reflect::get(&socket, &JsValue::from_str("emit"))
        .expect("read message emitter")
        .unchecked_into();

    let initial = vec![monitor(0, 0, 799, 599, 1), monitor(-800, 0, -1, 599, 0)];
    let changed = vec![monitor(0, 0, 1023, 767, 1)];
    let reactivated = vec![monitor(0, 0, 639, 479, 1), monitor(640, -100, 1279, 379, 0x8000_0000)];
    let [leftover, frames @ ..] = [
        server_data(ShareDataPdu::MonitorLayout(MonitorLayoutPdu { monitors: changed })),
        server_frame(ShareControlPdu::ServerDeactivateAll(ServerDeactivateAll)),
        server_frame(ShareControlPdu::ServerDemandActive(ServerDemandActive {
            pdu: DemandActive {
                source_descriptor: "test".to_owned(),
                capability_sets: Vec::new(),
            },
        })),
        server_data(ShareDataPdu::MonitorLayout(MonitorLayoutPdu { monitors: reactivated })),
        server_data(ShareDataPdu::FontMap(FontPdu::default())),
        ironrdp_core::encode_vec(&X224(McsMessage::DisconnectProviderUltimatum(
            DisconnectProviderUltimatum::from_reason(DisconnectReason::ProviderInitiated),
        )))
        .expect("encode disconnect"),
    ];
    for frame in frames {
        emit.call1(&socket, &js_sys::Uint8Array::from(frame.as_slice()).buffer())
            .expect("deliver server frame");
    }

    let layouts = js_sys::Array::new();
    let callback: js_sys::Function =
        js_sys::Function::new_with_args("layouts", "return layout => layouts.push(layout)")
            .call1(&JsValue::NULL, &layouts)
            .expect("create layout callback")
            .unchecked_into();
    let (writer_tx, _writer_rx) = mpsc::unbounded();
    let (input_events_tx, input_events_rx) = mpsc::unbounded();
    let desktop_size = connector::DesktopSize {
        width: 800,
        height: 600,
    };
    let config = build_config(
        Logon::default(),
        "ironrdp-web-test".to_owned(),
        DesktopSize {
            width: 800,
            height: 600,
        },
        false,
        SecurityConfig {
            enable_credssp: true,
            enable_standard_rdp_security: false,
        },
    );
    let session = Session {
        desktop_size: Cell::new(desktop_size),
        websocket: socket.clone().unchecked_into(),
        input_database: RefCell::new(ironrdp::input::Database::new()),
        writer_tx,
        input_events_tx,
        render_canvas: canvas,
        set_cursor_style_callback: js_sys::Function::new_no_args(""),
        set_cursor_style_callback_context: JsValue::NULL,
        canvas_resized_callback: None,
        audio_playback_callback: None,
        drive_request_callback: None,
        camera_callback: None,
        camera: None,
        monitor_layout_callback: Some(callback),
        input_events_rx: RefCell::new(Some(input_events_rx)),
        // The connection sequence already read the first frame, so the session must read it before the socket.
        rdp_reader: RefCell::new(Some((reader, BytesMut::from(leftover.as_slice())))),
        clipboard: RefCell::new(Some(None)),
        printer: RefCell::new(Some(None)),
        auto_reconnect_cookie: RefCell::new(None),
        pointer: std::rc::Rc::new(RefCell::new(None)),
        connection_result: RefCell::new(Some(connector::ConnectionResult {
            rail_support_level: None,
            io_channel_id: IO_CHANNEL_ID,
            user_channel_id: USER_CHANNEL_ID,
            message_channel_id: None,
            share_id: SHARE_ID,
            static_channels: ironrdp_svc::StaticChannelSet::new(),
            desktop_size,
            input_flags: InputFlags::empty(),
            enable_server_pointer: false,
            pointer_software_rendering: false,
            refresh_rect_support: false,
            suppress_output_support: false,
            window_support_level: None,
            monitor_layout: Some(MonitorLayoutPdu { monitors: initial }),
            network_characteristics: None,
            activation_factory: ConnectionActivationFactory::new(config, IO_CHANNEL_ID, USER_CHANNEL_ID),
            compression_type: None,
            server_rdp_version: RdpVersion::V5_PLUS,
        })),
    };

    match select(
        Box::pin(session.run()),
        Box::pin(gloo_timers::future::TimeoutFuture::new(5_000)),
    )
    .await
    {
        Either::Left((Ok(_), _)) => {}
        Either::Left((Err(error), _)) => panic!("session failed: {}", error.backtrace()),
        Either::Right(_) => panic!("session timed out"),
    }

    let observed: Vec<Vec<f64>> = layouts
        .iter()
        .map(|layout| {
            js_sys::Array::from(&layout)
                .iter()
                .map(|value| value.as_f64().expect("numeric monitor field"))
                .collect()
        })
        .collect();
    assert_eq!(
        observed,
        [
            vec![0.0, 0.0, 799.0, 599.0, 1.0, -800.0, 0.0, -1.0, 599.0, 0.0],
            vec![0.0, 0.0, 1023.0, 767.0, 1.0],
            vec![0.0, 0.0, 639.0, 479.0, 1.0, 640.0, -100.0, 1279.0, 379.0, 2147483648.0],
        ]
    );
}

/// The width and height of the PNG in a cursor data URL.
fn png_size(data_url: &str) -> (u32, u32) {
    let encoded = data_url.strip_prefix("data:image/png;base64,").expect("a PNG data URL");
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .expect("decode pointer PNG");
    let reader = png::Decoder::new(std::io::Cursor::new(bytes))
        .read_info()
        .expect("read pointer PNG header");
    let info = reader.info();
    (info.width, info.height)
}

#[wasm_bindgen_test]
async fn every_server_pointer_is_shown_and_keeps_the_session_running() {
    // oracle: regression — the first pointer bitmap of a session panicked in `run`, which ended the
    // session right after the canvas was sized and left the remote screen blank.
    let (fixture, _restore) = browser_fixture();
    let get = |name| js_sys::Reflect::get(&fixture, &JsValue::from_str(name)).expect("read browser fixture");
    let socket = get("socket");
    let canvas: HtmlCanvasElement = get("canvas").unchecked_into();
    let websocket =
        WebSocket::try_from(socket.clone().unchecked_into::<web_sys::WebSocket>()).expect("create WebSocket adapter");
    let (reader, _writer) = futures_util::AsyncReadExt::split(websocket);
    let emit: js_sys::Function = js_sys::Reflect::get(&socket, &JsValue::from_str("emit"))
        .expect("read message emitter")
        .unchecked_into();

    // The arrow of a 200% Windows desktop: 25x39 opaque pixels, hotspot at (5, 15).
    let xor_mask = vec![0xff; 76 * 39];
    let and_mask = vec![0u8; 4 * 39];
    let color = ColorPointerAttribute {
        cache_index: 0,
        hot_spot: Point16 { x: 5, y: 15 },
        width: 25,
        height: 39,
        xor_mask: &xor_mask,
        and_mask: &and_mask,
    };
    let [leftover, frames @ ..] = [
        server_pointer(color),
        server_pointer(color),
        ironrdp_core::encode_vec(&X224(McsMessage::DisconnectProviderUltimatum(
            DisconnectProviderUltimatum::from_reason(DisconnectReason::ProviderInitiated),
        )))
        .expect("encode disconnect"),
    ];
    for frame in frames {
        emit.call1(&socket, &js_sys::Uint8Array::from(frame.as_slice()).buffer())
            .expect("deliver server frame");
    }

    let styles = js_sys::Array::new();
    let callback: js_sys::Function = js_sys::Function::new_with_args(
        "styles",
        "return (kind, data, hotspotX, hotspotY, data2x) => styles.push([kind, data, hotspotX, hotspotY, data2x])",
    )
    .call1(&JsValue::NULL, &styles)
    .expect("create cursor style callback")
    .unchecked_into();
    let (writer_tx, _writer_rx) = mpsc::unbounded();
    let (input_events_tx, input_events_rx) = mpsc::unbounded();
    let desktop_size = connector::DesktopSize {
        width: 1600,
        height: 1200,
    };
    let config = build_config(
        Logon::default(),
        "ironrdp-web-test".to_owned(),
        DesktopSize {
            width: 1600,
            height: 1200,
        },
        false,
        SecurityConfig {
            enable_credssp: true,
            enable_standard_rdp_security: false,
        },
    );
    let session = Session {
        desktop_size: Cell::new(desktop_size),
        websocket: socket.clone().unchecked_into(),
        input_database: RefCell::new(ironrdp::input::Database::new()),
        writer_tx,
        input_events_tx,
        render_canvas: canvas,
        set_cursor_style_callback: callback,
        set_cursor_style_callback_context: JsValue::NULL,
        canvas_resized_callback: None,
        audio_playback_callback: None,
        drive_request_callback: None,
        camera_callback: None,
        camera: None,
        monitor_layout_callback: None,
        input_events_rx: RefCell::new(Some(input_events_rx)),
        rdp_reader: RefCell::new(Some((reader, BytesMut::from(leftover.as_slice())))),
        clipboard: RefCell::new(Some(None)),
        printer: RefCell::new(Some(None)),
        auto_reconnect_cookie: RefCell::new(None),
        pointer: std::rc::Rc::new(RefCell::new(None)),
        connection_result: RefCell::new(Some(connector::ConnectionResult {
            rail_support_level: None,
            io_channel_id: IO_CHANNEL_ID,
            user_channel_id: USER_CHANNEL_ID,
            message_channel_id: None,
            share_id: SHARE_ID,
            static_channels: ironrdp_svc::StaticChannelSet::new(),
            desktop_size,
            input_flags: InputFlags::empty(),
            enable_server_pointer: true,
            pointer_software_rendering: false,
            refresh_rect_support: false,
            suppress_output_support: false,
            window_support_level: None,
            monitor_layout: None,
            network_characteristics: None,
            activation_factory: ConnectionActivationFactory::new(config, IO_CHANNEL_ID, USER_CHANNEL_ID),
            compression_type: None,
            server_rdp_version: RdpVersion::V5_PLUS,
        })),
    };

    match select(
        Box::pin(session.run()),
        Box::pin(gloo_timers::future::TimeoutFuture::new(5_000)),
    )
    .await
    {
        Either::Left((Ok(_), _)) => {}
        Either::Left((Err(error), _)) => panic!("session failed: {}", error.backtrace()),
        Either::Right(_) => panic!("session timed out"),
    }

    // oracle: the browser draws the image matching the screen's density, so the session offers the pointer at its
    // size in CSS pixels (12x19) and at the server's own resolution (25x39) for a screen of two device pixels per
    // CSS pixel, with the hotspot in CSS pixels.
    // oracle: mutant the dense image left out, or scaled like the 1x one, which softens the pointer on such a screen.
    let shown = styles
        .iter()
        .map(|style| {
            let style = js_sys::Array::from(&style);
            let url = style.get(1).as_string().expect("pointer image data URL");
            let url_2x = style.get(4).as_string().expect("dense pointer image data URL");
            (
                style.get(0).as_string().expect("cursor kind"),
                png_size(&url),
                png_size(&url_2x),
                style.get(2).as_f64().expect("hotspot x"),
                style.get(3).as_f64().expect("hotspot y"),
            )
        })
        .collect::<Vec<_>>();
    assert_eq!(
        shown,
        [
            ("url".to_owned(), (12, 19), (25, 39), 2.0, 7.0),
            ("url".to_owned(), (12, 19), (25, 39), 2.0, 7.0),
        ]
    );
}
