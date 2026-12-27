// We'll define a single configuration object.
window.plugNmeetConfig = {
  // The URL of your plugNmeet server.
  serverUrl: '/meet',

  // Forces the web client into hybrid mode (native publisher + web subscriber).
  // In hybrid mode the web client hides local media controls and drives media
  // publishing through the native bridge.  Useful for testing, or when the
  // server-issued token already carries client_type = HYBRID_WEB.
  // force_hybrid_web: false,

  // This is helpful for external plugin development where images or other files are located
  // in another place.
  staticAssetsPath: '/meet/assets',

  // Custom logos. For best results, use direct HTTPS links.
  customLogo: {
    main_logo_light: 'https://acadynex.vita-m.com/brand/acadynex-mark-navy.svg?v=20261114',
    main_logo_dark: 'https://acadynex.vita-m.com/brand/acadynex-mark-light.svg?v=20261114',
  },

  // AdaptiveStream lets LiveKit automatically manage the quality of subscribed video tracks to optimize for bandwidth and CPU.
  enableAdaptiveStream: true,

  // Dynacast dynamically pauses video layers that are not being consumed by any subscribers,
  // significantly reducing publishing CPU and bandwidth usage.
  enableDynacast: true,

  // When using simulcast, LiveKit will publish up to three versions of the stream at various resolutions.
  // The client can then pick the most appropriate one.
  enableSimulcast: true,

  // Available options: 'vp8' | 'h264' | 'vp9' | 'av1'. Default: 'vp8'.
  videoCodec: 'vp8',
  videoCodecMobile: 'h264',

  // Available options: 'h90' | 'h180' | 'h216' | 'h360' | 'h540' | 'h720' | 'h1080' | 'h1440' | 'h2160'.
  // Default: 'h720'.
  defaultWebcamResolution: 'h720',

  // Available options: 'h360fps3' | 'h720fps5' | 'h720fps15' | 'h1080fps15' | 'h1080fps30'.
  // Default: 'h1080fps15'.
  defaultScreenShareResolution: 'h1080fps15',

  // Available options: 'telephone' | 'speech' | 'music' | 'musicStereo' | 'musicHighQuality' | 'musicHighQualityStereo'.
  // Default: 'music'.
  defaultAudioPreset: 'speech',

  // For local tracks, stop the underlying MediaStreamTrack when the track is muted (or paused).
  // On some platforms, this option is necessary to disable the microphone recording indicator.
  // Note: When this is enabled and BT devices are connected, they will transition between profiles
  // (e.g., HFP to A2DP), and there will be an audible difference in playback.
  stopMicTrackOnMute: true,

  // If true, the webcam view will be relocated and arranged based on the active speaker.
  // Default: true.
  focusActiveSpeakerWebcam: true,

  // The maximum number of webcams to display per page before pagination begins, based on device type.
  // Higher numbers will increase bandwidth and CPU usage.
  // You can provide partial values; any omitted values will fallback to the default settings.
  //
  // Max allowed values:
  // - desktop: 24 (recommended: 12 for better performance)
  // - tablet: 9
  // - mobile: 6
  maxNumDisplayWebcams: {
    desktop: 12,
    tablet: 9,
    mobile: 6,
  },

  // Disables the dark mode theme and the user's ability to toggle it.
  disableDarkMode: false,

  // Design customization in JS Object or JSON format.
  designCustomization: {
    primary_color: "#2B4162",
    dark_primary_color: "#A9BFE2",
    primary_btn_bg_color: "#2B4162",
    primary_btn_text_color: "#FFFFFF",
    secondary_color: "#3F4B60",
    dark_secondary_color: "#C9D3E4",
    secondary_btn_bg_color: "#F1EBF5",
    secondary_btn_text_color: "#2B4162",
    header_bg_color: "rgba(250, 247, 251, 0.92)",
    footer_bg_color: "rgba(250, 247, 251, 0.92)",
    footer_icon_bg_color: "#FFFFFF",
    footer_icon_color: "#2B4162",
    side_panel_bg_color: "#FFFFFF",
    background_color: "#F5F0F6",
  },

  // Whiteboard PreloadedLibraryItems, which should be an array of full library direct URLs.
  // You can get items from here: https://libraries.excalidraw.com
  /*whiteboardPreloadedLibraryItems: [
    'https://libraries.excalidraw.com/libraries/BjoernKW/UML-ER-library.excalidrawlib',
    'https://libraries.excalidraw.com/libraries/aretecode/decision-flow-control.excalidrawlib',
    'https://libraries.excalidraw.com/libraries/dbssticky/data-viz.excalidrawlib',
    'https://libraries.excalidraw.com/libraries/pgilfernandez/basic-shapes.excalidrawlib',
    'https://libraries.excalidraw.com/libraries/ocapraro/bubbles.excalidrawlib',
  ],*/

  // You can set default virtual background images here.
  // Make sure that you're using direct HTTPS links, otherwise the files may not load.
  /*virtualBackgroundImages: [
    'https://www.example.com/vb_bg/image1.png',
    'https://www.example.com/vb_bg/image2.png',
    'https://www.example.com/vb_bg/image3.png',
  ],*/

  // Databases older than this will be cleaned up on startup (in milliseconds).
  // Default: 6 hours.
  // dbMaxAgeMs: 6 * 60 * 60 * 1000,

  // The threshold for audio activity to be considered "speaking".
  // A higher value requires a louder input to trigger the speaking indicator.
  // Default: 0.1.
  // speakingThreshold: 0.1,
};
