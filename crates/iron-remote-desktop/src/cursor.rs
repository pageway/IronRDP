#[derive(Debug)]
pub enum CursorStyle {
    Default,
    Hidden,
    Url {
        data: String,
        /// The same cursor at twice the bitmap density, for screens that draw two device pixels per CSS pixel.
        /// `None` when the backend has no denser image to offer.
        data_2x: Option<String>,
        hotspot_x: u16,
        hotspot_y: u16,
    },
}
