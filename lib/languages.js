'use strict';

/* Hermeneus - languages offered as translation targets (codes understood by all three engines). */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.HLanguages = api;
})(typeof self !== 'undefined' ? self : this, function () {
  const LANGUAGES = [
    ['en', 'English'], ['ja', '日本語 (Japanese)'], ['zh-CN', '简体中文 (Chinese, simplified)'],
    ['zh-TW', '繁體中文 (Chinese, traditional)'], ['ko', '한국어 (Korean)'], ['es', 'Español (Spanish)'],
    ['fr', 'Français (French)'], ['de', 'Deutsch (German)'], ['it', 'Italiano (Italian)'],
    ['pt', 'Português (Portuguese)'], ['ru', 'Русский (Russian)'], ['uk', 'Українська (Ukrainian)'],
    ['pl', 'Polski (Polish)'], ['nl', 'Nederlands (Dutch)'], ['sv', 'Svenska (Swedish)'],
    ['da', 'Dansk (Danish)'], ['fi', 'Suomi (Finnish)'], ['no', 'Norsk (Norwegian)'],
    ['cs', 'Čeština (Czech)'], ['el', 'Ελληνικά (Greek)'], ['tr', 'Türkçe (Turkish)'],
    ['ar', 'العربية (Arabic)'], ['he', 'עברית (Hebrew)'], ['fa', 'فارسی (Persian)'],
    ['hi', 'हिन्दी (Hindi)'], ['bn', 'বাংলা (Bengali)'], ['ta', 'தமிழ் (Tamil)'], ['sa', 'संस्कृतम् (Sanskrit)'],
    ['th', 'ไทย (Thai)'], ['vi', 'Tiếng Việt (Vietnamese)'], ['id', 'Bahasa Indonesia'],
    ['ms', 'Bahasa Melayu (Malay)'], ['hu', 'Magyar (Hungarian)'], ['ro', 'Română (Romanian)'],
    ['bg', 'Български (Bulgarian)'], ['la', 'Latina (Latin)'],
  ];
  const nameOf = (code) => (LANGUAGES.find((l) => l[0] === code) || [code, code])[1];
  return { LANGUAGES, nameOf };
});
