import { createContext, useContext, useMemo } from 'react'
import type { ReactNode } from 'react'
import { DEFAULT_LOCALE, getCopy, pick } from './i18n'
import type { CopyDictionary } from './i18n'
import type { Locale } from './types'

interface LocaleBundle {
  locale: Locale
  copy: CopyDictionary
  t: (zh: string, en: string) => string
}

const LocaleContext = createContext<LocaleBundle>({
  locale: DEFAULT_LOCALE,
  copy: getCopy(DEFAULT_LOCALE),
  t: (zh) => zh,
})

export function LocaleProvider({
  locale,
  children,
}: {
  locale: Locale
  children: ReactNode
}) {
  const value = useMemo<LocaleBundle>(
    () => ({
      locale,
      copy: getCopy(locale),
      t: (zh, en) => pick(locale, zh, en),
    }),
    [locale],
  )

  return <LocaleContext.Provider value={value}>{children}</LocaleContext.Provider>
}

export function useLocale() {
  return useContext(LocaleContext)
}
