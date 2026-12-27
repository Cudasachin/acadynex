// ============================================================================
// plugNmeet web client — LOCAL configuration
//
// Same file as infrastructure/plugnmeet/client/dist/assets/config.js, with the
// three origin-bound values pointed at the local stack. It is mounted over the
// vendored file inside the plugnmeet-server container.
//
// The classroom is served from the SAME nginx origin as the Acadynex app
// (http://localhost:8080), which is what keeps the classroom iframe
// same-origin and therefore allowed by the app's CSP (`frame-src 'self'`).
//
//   serverUrl        the client's API base. The client calls
//                   `<serverUrl>/api/...`, and nginx rewrites
//                   /meet/<x> -> /<x> before proxying to plugnmeet-server.
//   staticAssetsPath where the locale files and the virtual-background assets
//                   are fetched from.
//
// ── WHY THESE ARE RELATIVE PATHS ─────────────────────────────────────────────
// The classroom is opened by TWO different browsers, and they do not share an
// origin:
//
//   * the user's browser, on the host, at http://localhost:8080/meet/
//   * the RECORDER's headless Chrome, inside the plugnmeet-recorder container
//     (it opens `join_host` from recorder-config.yaml to record the class)
//
// An absolute serverUrl can only be right for one of them. `localhost:8080` is
// the user's origin but is the recorder's own loopback; `frontend:8080` is the
// recorder's origin but does not resolve on the host.
//
// A path is resolved against the PAGE's own origin, so it is correct for both:
//   user's browser  -> http://localhost:8080/meet/api/...
//   recorder's box  -> http://frontend/meet/api/...
// nginx has server_name `_`, so it answers both.
//
// The client treats serverUrl as an axios baseURL (client/src/helpers/api/
// plugNmeetAPI.ts:16) and never parses it as a URL, so a path is safe.
// ============================================================================
window.plugNmeetConfig = {
  serverUrl: '/meet',

  staticAssetsPath: '/meet/assets',

  // The brand marks are served by the LMS origin. An empty value leaves the
  // plugNmeet default logo in place, which is honest for a local run.
  customLogo: {
    main_logo_light: 'https://acadynex.vita-m.com/brand/acadynex-mark-navy.svg?v=20261114',
    main_logo_dark: 'https://acadynex.vita-m.com/brand/acadynex-mark-light.svg?v=20261114',
  },

  enableAdaptiveStream: true,
  enableDynacast: true,
  enableSimulcast: true,

  videoCodec: 'vp8',
  videoCodecMobile: 'h264',

  defaultWebcamResolution: 'h720',
  // Balanced 1080p15 -> 720p adaptive screen-share preset for crisp lecture slides.
  defaultScreenShareResolution: 'h1080fps15',

  defaultAudioPreset: 'speech',

  stopMicTrackOnMute: true,

  focusActiveSpeakerWebcam: true,

  maxNumDisplayWebcams: {
    desktop: 12,
    tablet: 9,
    mobile: 6,
  },

  // One theme, always. The classroom is a dark canvas; letting the client
  // switch to a light chrome left its controls unreadable with this palette.
  // Both themes are supported: the switcher in the header toggles them and
  // the palette lives in src/styles/variables.css (--pnm-* / body.dark).
  disableDarkMode: false,

  // Acadynex classroom palette — the same values the LMS sends with every
  // join token (backend/src/services/plugnmeetAdapter.js). The client merges
  // the token's custom_design over this block, so the two must not drift.
  designCustomization: {
    primary_color: '#2B4162',
    dark_primary_color: '#A9BFE2',
    primary_btn_bg_color: '#2B4162',
    primary_btn_text_color: '#FFFFFF',
    secondary_color: '#3F4B60',
    dark_secondary_color: '#C9D3E4',
    secondary_btn_bg_color: '#F1EBF5',
    secondary_btn_text_color: '#2B4162',
    header_bg_color: 'rgba(250, 247, 251, 0.92)',
    footer_bg_color: 'rgba(250, 247, 251, 0.92)',
    footer_icon_bg_color: '#FFFFFF',
    footer_icon_text_color: '#2B4162',
    side_panel_bg_color: '#FFFFFF',
    background_color: '#F5F0F6',
  },
};
