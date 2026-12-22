import type { Metadata, Viewport } from 'next'
import type { ReactNode } from 'react'
import './globals.css'
import { BottomNav } from '@/components/layout/BottomNav'
import { TopAppBar } from '@/components/layout/TopAppBar'
import { SiteFooter } from '@/components/layout/SiteFooter'
import { WebAppJsonLd, OrganizationJsonLd, WebSiteJsonLd } from '@/components/seo/JsonLd'
import { ServiceWorkerRegistrar } from '@/components/pwa/ServiceWorkerRegistrar'
import { AnalyticsTracker } from '@/components/analytics/AnalyticsTracker'
import { GoogleAnalytics } from '@/components/analytics/GoogleAnalytics'
import { PreferencesHydrator } from '@/components/settings/PreferencesHydrator'
import { ClientSettingsProviders } from '@/components/settings/ClientSettingsProviders'
import { FramerMotionProvider } from '@/components/providers/FramerMotionProvider'
// Static import on purpose: next/dynamic here split nothing (the modal still ships in
// the layout chunks), but its lazy reference made a cold render's RSC rows differ from
// a warm render's (seen on /), so ISR could write an "updated" copy with unchanged data.
import { OnboardingModal } from '@/components/ui/OnboardingModal'
import { ServiceNoticeModal } from '@/components/ui/ServiceNoticeModal'
import { PriceAssistant } from '@/components/assistant/PriceAssistant'

import { SITE_URL, GOOGLE_SITE_VERIFICATION } from '@/lib/env'
import { ONBOARDING_HEAD_SCRIPT, ONBOARDING_HIDE_CSS } from '@/lib/onboarding'

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: {
    default: '農時價 — 台灣蔬果批發行情即時查詢',
    template: '%s | 農時價',
  },
  description: '免費查詢台灣全台果菜市場交易行情與蔬果時價，今日菜價、歷史漲跌趨勢與各市場比價，蔬菜、水果、菇類行情一站掌握。',
  keywords: ['台灣菜價', '批發市場行情', '今日菜價查詢', '農產品歷史價格', '蔬菜價格', '水果價格', '批發價', '蔬果時價', '果菜市場交易行情'],
  authors: [{ name: '農時價 VeggiePrice TW' }],
  creator: '農時價 VeggiePrice TW',
  openGraph: {
    type: 'website',
    locale: 'zh_TW',
    url: SITE_URL,
    siteName: '農時價 VeggiePrice TW',
    title: '農時價 — 台灣蔬果批發行情即時查詢',
    description: '免費查詢台灣全台批發市場今日菜價、歷史漲跌趨勢與各市場比價',
    images: [{ url: '/api/og', width: 1200, height: 630, alt: '農時價 VeggiePrice TW' }],
  },
  twitter: {
    card: 'summary_large_image',
    title: '農時價 — 台灣蔬果批發行情即時查詢',
    description: '免費查詢台灣全台批發市場今日菜價、歷史漲跌趨勢與各市場比價',
    images: ['/api/og'],
  },
  icons: {
    icon: [
      { url: '/favicon.ico', sizes: '16x16 32x32 48x48' },
      { url: '/icons/icon-32.png', sizes: '32x32', type: 'image/png' },
      { url: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
    ],
    shortcut: '/favicon.ico',
    apple: { url: '/icons/apple-touch-icon.png', sizes: '180x180' },
  },
  manifest: '/manifest.json',
  // No site-wide canonical: child segments inherit `alternates`, so a root
  // canonical would mark every page without its own (e.g. /search) as a
  // duplicate of the homepage. Each indexable page declares its own.
  robots: { index: true, follow: true },
  ...(GOOGLE_SITE_VERIFICATION && {
    verification: { google: GOOGLE_SITE_VERIFICATION },
  }),
}

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  themeColor: '#0d631b',
}

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="zh-TW" suppressHydrationWarning>
      <head>
        {/* Icons render on the first screen (top bar, bottom nav); fetch the font with the CSS, not after it. */}
        <link rel="preload" href="/fonts/material-symbols-outlined.woff2?v=8cc4479c80" as="font" type="font/woff2" crossOrigin="anonymous" />
        {/* Server-rendered onboarding sheet: hide it before first paint for returning (or no-JS) visitors. */}
        <script dangerouslySetInnerHTML={{ __html: ONBOARDING_HEAD_SCRIPT }} />
        <style dangerouslySetInnerHTML={{ __html: ONBOARDING_HIDE_CSS }} />
        <noscript>
          <style dangerouslySetInnerHTML={{ __html: '.onboarding-root{display:none}' }} />
        </noscript>
        <OrganizationJsonLd />
        <WebSiteJsonLd />
        <WebAppJsonLd />
      </head>
      <body className="font-sans min-h-dvh bg-background pb-[calc(6rem+env(safe-area-inset-bottom))]" suppressHydrationWarning>
        <a href="#main-content" className="skip-link">跳至主要內容</a>
        <PreferencesHydrator />
        <ClientSettingsProviders />
        <ServiceWorkerRegistrar />
        <AnalyticsTracker />
        <GoogleAnalytics />
        <TopAppBar />
        <FramerMotionProvider>
          <div className="md:flex">
            <main id="main-content" tabIndex={-1} className="flex-1 max-w-7xl mx-auto w-full">{children}</main>
          </div>
          <SiteFooter />
          <BottomNav />
          <PriceAssistant />
        </FramerMotionProvider>
        <OnboardingModal />
        <ServiceNoticeModal />
      </body>
    </html>
  )
}
