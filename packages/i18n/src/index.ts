import { setupI18n } from "@lingui/core";
import type { I18n, Locales, Messages } from "@lingui/core";
import {
  detectLocale,
  resolveLocale,
  type LocaleDetectionOptions,
  type LocaleResolution,
  type ParcaeI18nConfig,
} from "./locale";

export * from "./locale";
export * from "./catalog";

export interface ParcaeI18nContext<TLocale extends string = string>
  extends LocaleResolution<TLocale> {
  i18n: I18n;
}

export async function createI18n<TLocale extends string>(
  config: ParcaeI18nConfig<TLocale>,
  requestedLocale?: string | null,
): Promise<ParcaeI18nContext<TLocale>> {
  return contextOf(config, resolveLocale(requestedLocale, config));
}

async function contextOf<TLocale extends string>(
  config: ParcaeI18nConfig<TLocale>,
  resolution: LocaleResolution<TLocale>,
): Promise<ParcaeI18nContext<TLocale>> {
  const i18n = setupI18n({ missing: config.missing });
  await activateLocaleIfCurrent(i18n, config, resolution.locale, () => true);
  return { ...resolution, i18n };
}

/** @internal React cancellation boundary: stale loads never activate. */
export async function activateLocaleIfCurrent<TLocale extends string>(
  i18n: I18n,
  config: ParcaeI18nConfig<TLocale>,
  locale: TLocale,
  isCurrent: () => boolean,
): Promise<boolean> {
  const messages = await config.loadMessages(locale);
  if (!isCurrent()) return false;
  i18n.loadAndActivate({
    locale,
    locales: getFormatLocales(config, locale),
    messages,
  });
  return true;
}

export function getFormatLocales<TLocale extends string>(
  config: ParcaeI18nConfig<TLocale>,
  locale: TLocale,
): Locales {
  return config.defaultLocale === locale ? [locale] : [locale, config.defaultLocale];
}

export function createI18nMiddleware<TLocale extends string>(
  config: ParcaeI18nConfig<TLocale>,
  options: LocaleDetectionOptions = {},
) {
  return async function parcaeI18nMiddleware(
    req: any,
    res: any,
    next: (err?: unknown) => void,
  ): Promise<void> {
    try {
      const context = await contextOf(config, detectLocale(req, config, options));
      const { locale, i18n } = context;
      req.locale = locale;
      req.i18n = i18n;
      req.i18nContext = context;

      if (res?.locals) {
        res.locals.locale = locale;
        res.locals.i18n = i18n;
        res.locals.i18nContext = context;
      }

      if (typeof res?.setHeader === "function") {
        res.setHeader("Content-Language", locale);
      }

      next();
    } catch (err) {
      next(err);
    }
  };
}

export type { I18n, Messages };
