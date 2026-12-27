export const APP_DIMENSIONS = {
  sidePanel: {
    minWidth: 280,
    maxWidth: 480,
  },
  verticalWebcams: {
    extendedRestoreMinWidth: 1400,
  },
  breakpoints: {
    pc: 1024, // PC-only drag handle
    wide: 1760, // 3xl in px
  },
} as const;

/** Alias for main-area imports. */
export const MAIN_AREA_DIMENSIONS = {
  sidePanel: APP_DIMENSIONS.sidePanel,
  verticalWebcams: APP_DIMENSIONS.verticalWebcams,
  breakpoints: APP_DIMENSIONS.breakpoints,
} as const;

/**
 * Static Tailwind slices (single source for class strings).
 * Literals live here so the Tailwind scanner still finds them;
 * components interpolate these instead of hardcoding.
 */
export const APP_LAYOUT_CLASSES = {
  // Slim chrome: 54px bars on both edges ate ~110px of a laptop viewport
  // before a single video frame. 44/46 keeps every control at full size —
  // nothing inside shrinks, the padding does. The notification geometry
  // below is derived from these two numbers; change them together.
  headerHeight: 'min-h-[44px] 3xl:min-h-[52px]',
  footerHeight: 'h-[46px] 3xl:h-[60px]',
  notificationsPanel:
    'w-[300px] 3xl:w-[340px] h-[calc(100%-90px)] 3xl:h-[calc(100%-112px)] top-[44px] 3xl:top-[52px]',
  notificationsScroll: 'h-[calc(100vh-128px)] 3xl:h-[calc(100vh-152px)]',
  sidePanel: {
    width: 'md:w-[var(--side-panel-width,300px)] 3xl:w-[var(--side-panel-width,340px)]',
    mobileHeight: 'h-[45%] max-h-[300px] min-h-[180px]',
    defaultWidth: 300, // fallback inside the var() above
    defaultWidthWide: 340,
  },
  middleAreaOpen:
    'pb-[240px] sm:pb-[300px] md:pb-0 md:pe-[var(--side-panel-width,300px)] 3xl:pe-[var(--side-panel-width,340px)]',
  activeSpeakersOpen:
    'md:w-[calc(100%-var(--side-panel-width,300px))] 3xl:w-[calc(100%-var(--side-panel-width,340px))]',
  verticalWebcams: {
    stripWidth: 'md:w-[212px]',
    stripWidthExtended: 'xl:w-[416px]',
    stripWidthCompact: 'w-[140px]',
    bottomBarHeight: 'h-[110px]',
  },
} as const;
