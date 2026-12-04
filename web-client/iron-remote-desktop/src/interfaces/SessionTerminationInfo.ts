export interface SessionTerminationInfo {
    reason(): string;
    errorCode(): number | undefined;
}
