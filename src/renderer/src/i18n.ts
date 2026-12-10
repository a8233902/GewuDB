import { useStore } from './store/useStore'
import { t as translate, tr as decode, normLang, type Lang } from '@shared/i18n'

/** 组件内使用：const { t, m } = useI18n() */
export function useI18n() {
  const lang = normLang(useStore(s => s.settings.language))
  return {
    lang,
    /** 静态 UI 文案 */
    t: (key: string, params?: Record<string, string | number>) => translate(lang, key, params),
    /** 主进程返回的中英双语消息（错误、进度、预检等） */
    m: (text: unknown) => decode(lang, text)
  }
}

/** 非组件代码（工具函数、事件回调）使用 */
export const currentLang = (): Lang => normLang(useStore.getState().settings.language)
export const tPlain = (key: string, params?: Record<string, string | number>) => translate(currentLang(), key, params)
export const mPlain = (text: unknown) => decode(currentLang(), text)

/**
 * 英文名词按数量变形：1 tab / 3 tabs。
 * 词条里的英文名词统一写单数，复数只在英文且 n ≠ 1 时追加 s；中文没有单复数，原样返回。
 * 配合 '{n} 个{name}' 等句式使用。
 */
export const pluralize = (lang: Lang, n: number, word: string) =>
  lang === 'en' && n !== 1 ? `${word}s` : word
