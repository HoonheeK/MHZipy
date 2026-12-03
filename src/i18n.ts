import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';

// 기본/주요 언어(en, ko)만 초기 번들에 포함하고 나머지 24개 로케일은 필요 시 지연 로드
import en from './locales/en.json';
import ko from './locales/ko.json';

const localeLoaders = import.meta.glob<{ default: Record<string, unknown> }>([
  './locales/*.json',
  '!./locales/en.json',
  '!./locales/ko.json',
]);

const SUPPORTED_LANGUAGES = new Set<string>([
  'ar', 'bn', 'cs', 'de-AT', 'de', 'el', 'en', 'es', 'fr', 'id',
  'it', 'ja', 'km', 'ko', 'lo', 'mn', 'ms', 'my', 'pl', 'ru',
  'th', 'tr', 'vi', 'yue', 'zh-TW', 'zh',
]);

const resources = {
  en: { translation: en },
  ko: { translation: ko },
};

const loadedLanguages = new Set<string>(['en', 'ko']);
const pendingLanguageLoads = new Map<string, Promise<void>>();

export async function ensureLanguageLoaded(lng: string): Promise<void> {
  if (!lng || loadedLanguages.has(lng) || !SUPPORTED_LANGUAGES.has(lng)) return;

  const existing = pendingLanguageLoads.get(lng);
  if (existing) return existing;

  const loader = localeLoaders[`./locales/${lng}.json`];
  if (!loader) return;

  const loadPromise = loader()
    .then((mod) => {
      const bundle = mod?.default ?? mod;
      i18n.addResourceBundle(lng, 'translation', bundle, true, true);
      loadedLanguages.add(lng);
    })
    .catch((err) => {
      console.warn(`Failed to lazy-load locale "${lng}":`, err);
    })
    .finally(() => {
      pendingLanguageLoads.delete(lng);
    });

  pendingLanguageLoads.set(lng, loadPromise);
  return loadPromise;
}

const getInitialLanguage = (): string => {
  try {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const urlLang = params.get('lang');
      if (urlLang && SUPPORTED_LANGUAGES.has(urlLang)) {
        return urlLang;
      }
      const savedLang = localStorage.getItem('appLanguage') || localStorage.getItem('i18nextLng');
      if (savedLang && SUPPORTED_LANGUAGES.has(savedLang)) {
        return savedLang;
      }
    }
  } catch (e) {
    console.warn('Failed to detect initial language:', e);
  }
  return 'en';
};

const initialLanguage = getInitialLanguage();

i18n
  .use(initReactI18next)
  .init({
    resources,
    lng: loadedLanguages.has(initialLanguage) ? initialLanguage : 'en',
    fallbackLng: 'en',
    interpolation: {
      escapeValue: false // React already safes from xss
    }
  });

// changeLanguage 호출 시 미로드 로케일을 자동으로 동적 로드한 뒤 언어 전환
const originalChangeLanguage = i18n.changeLanguage.bind(i18n);
i18n.changeLanguage = ((lng?: string, callback?: Parameters<typeof originalChangeLanguage>[1]) => {
  if (lng && SUPPORTED_LANGUAGES.has(lng) && !loadedLanguages.has(lng)) {
    return ensureLanguageLoaded(lng).then(() => originalChangeLanguage(lng, callback));
  }
  return originalChangeLanguage(lng, callback);
}) as typeof i18n.changeLanguage;

if (!loadedLanguages.has(initialLanguage)) {
  ensureLanguageLoaded(initialLanguage).then(() => {
    originalChangeLanguage(initialLanguage);
  });
}

if (typeof window !== 'undefined') {
  i18n.on('languageChanged', (lng) => {
    try {
      localStorage.setItem('appLanguage', lng);
      localStorage.setItem('i18nextLng', lng);
    } catch {}
  });
}

export default i18n;

