import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { BrowserRouter } from 'react-router-dom'
import './index.css'
import App from './App.tsx'
import { AnalyticsProvider } from '../components/analytics/analytics-provider.tsx'
import { SessionBoundary } from '../components/auth/session-boundary.tsx'
import { DesktopPreload } from '../components/desktop-preload.tsx'
import { DeviceTools } from '../components/device-tools.tsx'
import { DesktopTitleBar } from '../components/layout/desktop-title-bar.tsx'
import { CrashState } from '../components/errors/crash-state.tsx'
import { ErrorBoundary } from '../components/errors/error-boundary.tsx'
import { Toaster } from '../components/ui/toast.tsx'
import { TooltipProvider } from '../components/ui/tooltip.tsx'
import { DesktopOAuthBootstrap } from '../hooks/use-desktop-oauth.ts'
import { forgetPreviousAccountsData } from '@/hooks/use-session'
import { initAnalytics } from '@/lib/analytics'
import { DesktopCacheContext } from '@/lib/desktop-cache-context'
import { prepareDesktopCache } from '@/lib/query-cache'

initAnalytics()

async function start() {
  const queryClient = new QueryClient()
  forgetPreviousAccountsData(queryClient)
  // Loaded before the first render, so cached pages never show a skeleton.
  // Without it the app still has to render.
  const desktopCache = await prepareDesktopCache(queryClient).catch(() => null)

  createRoot(document.getElementById('root')!).render(
    <QueryClientProvider client={queryClient}>
      <DesktopCacheContext value={desktopCache}>
        <TooltipProvider>
          <BrowserRouter>
            {/* Outside the boundary, so a crashed app can still be moved. */}
            <DesktopTitleBar />
            <ErrorBoundary
              fallback={
                <CrashState
                  className="min-h-svh px-6 md:min-h-svh"
                  onReload={() => window.location.assign('/')}
                />
              }
            >
              <AnalyticsProvider>
                <SessionBoundary>
                  <Toaster />
                  <DesktopOAuthBootstrap />
                  <DesktopPreload />
                  <DeviceTools />
                  <App />
                </SessionBoundary>
              </AnalyticsProvider>
            </ErrorBoundary>
          </BrowserRouter>
        </TooltipProvider>
      </DesktopCacheContext>
    </QueryClientProvider>,
  )
}

void start()
