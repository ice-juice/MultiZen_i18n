/** The OS login-item registration is authoritative; it is not duplicated in settings.json. */
export interface StartupStatus {
  supported: boolean;
  enabled: boolean;
  errorCode?: string;
}
