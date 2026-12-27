import { useCallback, useEffect } from 'react';
import { once } from 'es-toolkit';

import {
  updateFocusActiveSpeakerWebcam,
  updateMaxNumDisplayWebcams,
} from '../../store/slices/roomSettingsSlice';
import { useAppDispatch } from '../../store';
import { getConfigValue } from '../utils';
import { IMaxNumDisplayWebcams } from '../../store/slices/interfaces/roomSettings';

export interface ICustomDesignParams {
  primary_color?: string;
  /** Accent used when body has .dark; falls back to skipping the dark rule. */
  dark_primary_color?: string;
  primary_btn_bg_color?: string;
  primary_btn_text_color?: string;

  secondary_color?: string;
  dark_secondary_color?: string;
  secondary_btn_bg_color?: string;
  secondary_btn_text_color?: string;

  background_color?: string;
  background_image?: string;

  header_bg_color?: string;
  footer_bg_color?: string;
  footer_icon_bg_color?: string;
  footer_icon_color?: string;

  // @deprecated  Use `side-panel-bg-color` instead.
  right_side_bg_color?: string;
  side_panel_bg_color?: string;

  custom_css_url?: string;
  custom_logo?: string;
  /**
   * Logo for the LIGHT header. A single mark cannot serve both themes: our
   * white mark is invisible on the white light-theme header, and a navy mark
   * would be invisible on the dark one. When present it fills main_logo_dark
   * (the client's name for the logo shown when the theme is NOT dark); when
   * absent the old single-logo behaviour is preserved.
   */
  custom_logo_dark?: string;
}

// Surface and button colours (background/header/footer/side-panel/primary-
// btn…) are intentionally NOT emitted here any more. They are owned by the
// --pnm-* palette variables in src/styles/variables.css, which flip with
// body.dark — emitting a single server-sent value per key could only ever
// describe ONE theme, and the rules lost the cascade to common.css anyway.
// This hook now only paints ACCENTS (text/icon colours, Excalidraw tints),
// which have no variable of their own, in both themes.

function isObject(value: any): value is object {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const useClientCustomization = () => {
  const dispatch = useAppDispatch();

  // different config related customization
  useEffect(() => {
    const focusActiveSpeakerWebcam = getConfigValue<boolean>(
      'focusActiveSpeakerWebcam',
      true,
      'FOCUS_ACTIVE_SPEAKER_WEBCAM',
    );
    dispatch(updateFocusActiveSpeakerWebcam(focusActiveSpeakerWebcam));

    const maxNumDisplayWebcams = getConfigValue<IMaxNumDisplayWebcams>('maxNumDisplayWebcams');

    if (
      maxNumDisplayWebcams &&
      isObject(maxNumDisplayWebcams) &&
      (maxNumDisplayWebcams.desktop || maxNumDisplayWebcams.tablet || maxNumDisplayWebcams.mobile)
    ) {
      dispatch(updateMaxNumDisplayWebcams(maxNumDisplayWebcams));
    }
  }, [dispatch]);

  // oxlint-disable-next-line exhaustive-deps
  const freezeConfig = useCallback(
    // oxlint-disable-next-line react/use-memo
    once(() => {
      setTimeout(() => {
        const config = (window as any).plugNmeetConfig;
        if (config && typeof config === 'object') {
          // 1. Freeze the configuration object to make its properties read-only.
          // This prevents accidental modifications to the object's contents.
          Object.freeze(config);

          // 2. Redefine the property on the window object to be non-writable and non-configurable.
          // This prevents the entire `plugNmeetConfig` object from being reassigned (e.g., to null) or deleted.
          Object.defineProperty(window, 'plugNmeetConfig', {
            value: config,
            writable: false,
            configurable: false,
          });
        }
      }, 500);
    }),
    [],
  );

  // design customization
  useEffect(() => {
    const urlParams = new URLSearchParams(window.location.search);
    let customDesign = urlParams.get('custom_design');

    if (!customDesign || customDesign === '{}') {
      customDesign = getConfigValue<string>(
        'designCustomization',
        undefined,
        'DESIGN_CUSTOMIZATION',
      );
    } else {
      // set customization value from URL
      (window as any).plugNmeetConfig.designCustomization = customDesign;
    }

    if (!customDesign || customDesign === '{}') {
      freezeConfig();
      return;
    }

    let designCustomParams: ICustomDesignParams = {};
    if (typeof customDesign === 'object') {
      designCustomParams = customDesign;
    } else {
      try {
        designCustomParams = JSON.parse(customDesign);
      } catch (e) {
        console.error("can't parse custom design params", e);
        freezeConfig();
        return;
      }
    }

    // first set the logo
    if (designCustomParams.custom_logo) {
      // The slots are named for the THEME they serve: main_logo_light shows on
      // the white light-theme header, main_logo_dark on the dark one. One mark
      // cannot serve both — a white mark vanishes on white, a navy mark on
      // navy — so a second key fills the light slot when the LMS sends one.
      // Without it, the old single-logo behaviour is preserved exactly.
      (window as any).plugNmeetConfig.customLogo = {
        main_logo_light: designCustomParams.custom_logo_dark ?? designCustomParams.custom_logo,
        main_logo_dark: designCustomParams.custom_logo,
      };
    }
    freezeConfig();

    let css = '';

    if (designCustomParams.primary_color) {
      const color = designCustomParams.primary_color;
      css += `body:not(.dark) .primaryColor{ color: ${color}}`;
      css += `body:not(.dark) .text-primary-color { color: ${color}}`;
      css += `body:not(.dark) .placeholder\\:text-primaryColor\\/70::placeholder { color: ${color}}`;
      css += `body:not(.dark) .bg-primary-color { background: ${color} !important;}`;
      css += `body:not(.dark) .hover\\:bg-primaryColor:hover { background: ${color} !important;}`;
      css += `body:not(.dark) .border-primary-color { border-color: ${color} !important;}`;
      css += `body:not(.dark) .excalidraw {
        --color-primary: ${color};
        --color-primary-darker: ${color};
        --color-primary-darkest: ${color};
      }`;
      // Dark theme accent: the light-theme accent (cobalt) is too dim on a
      // near-black canvas, so a separate dark_* value is painted when the
      // server sends one.
      if (designCustomParams.dark_primary_color) {
        const dark = designCustomParams.dark_primary_color;
        css += `body.dark .primaryColor{ color: ${dark}}`;
        css += `body.dark .text-primary-color { color: ${dark}}`;
        css += `body.dark .placeholder\\:text-primaryColor\\/70::placeholder { color: ${dark}}`;
        css += `body.dark .bg-primary-color { background: ${dark} !important;}`;
        css += `body.dark .hover\\:bg-primaryColor:hover { background: ${dark} !important;}`;
        css += `body.dark .border-primary-color { border-color: ${dark} !important;}`;
      }
    }

    if (designCustomParams.secondary_color) {
      const color = designCustomParams.secondary_color;
      css += `body:not(.dark) .secondaryColor { color: ${color} !important;}`;
      css += `body:not(.dark) .text-secondary-color { color: ${color} !important;}`;
      css += `body:not(.dark) .bg-secondary-color { background: ${color} !important;}`;
      css += `body:not(.dark) .hover\\:text-secondaryColor:hover { color: ${color} !important;}`;
      css += `body:not(.dark) .group:hover .group-hover\\:text-secondaryColor { color: ${color} !important;}`;
      css += `body:not(.dark) .bg-secondaryColor, .hover:bg-secondaryColor:hover { background: ${color} !important;}`;
      css += `body:not(.dark) .hover:bg-secondaryColor:hover { background: ${color} !important;}`;
      css += `body:not(.dark) .border-secondary-color { border-color: ${color} !important;}`;
      css += `body:not(.dark) .excalidraw { --color-primary-light: ${color}; }`;
      if (designCustomParams.dark_secondary_color) {
        const dark = designCustomParams.dark_secondary_color;
        css += `body.dark .secondaryColor { color: ${dark} !important;}`;
        css += `body.dark .text-secondary-color { color: ${dark} !important;}`;
        css += `body.dark .bg-secondary-color { background: ${dark} !important;}`;
        css += `body.dark .border-secondary-color { border-color: ${dark} !important;}`;
      }
    }

    // Surfaces (canvas, header, footer, side panel, inputs, primary/secondary
    // buttons) are painted by common.css from the --pnm-* variables — see the
    // note on ICustomDesignParams. The server-sent surface colours are
    // accepted but deliberately not emitted.

    const head = document.head;
    let link: HTMLLinkElement, style: HTMLStyleElement;

    if (designCustomParams.custom_css_url) {
      link = document.createElement('link');
      link.type = 'text/css';
      link.rel = 'stylesheet';
      link.href = designCustomParams.custom_css_url;
      head.appendChild(link);
    }

    if (css !== '') {
      style = document.createElement('style');
      style.id = 'plugNmeetCustomization';
      style.textContent = css;
      head.appendChild(style);
    }

    return () => {
      if (css !== '') {
        const customStyle = document.getElementById('plugNmeetCustomization');
        if (customStyle) {
          head.removeChild(customStyle);
        }
      }
      if (designCustomParams.custom_css_url && link) {
        head.removeChild(link);
      }
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies
  }, [dispatch, freezeConfig]);
};

export default useClientCustomization;
