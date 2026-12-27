import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { BrowserRouter } from 'react-router-dom'
import './index.css'
import App from './App.tsx'
import { AnalyticsProvider } from '../components/analytics/analytics-provider.tsx'
import { SessionBoundary } from '../components/auth/session-boundary.tsx'
import { CrashState } from '../components/errors/crash-state.tsx'
import { ErrorBoundary } from '../components/errors/error-boundary.tsx'
import { Toaster } from '../components/ui/toast.tsx'
import { TooltipProvider } from '../components/ui/tooltip.tsx'
import { DesktopOAuthBootstrap } from '../hooks/use-desktop-oauth.ts'
import { forgetPreviousAccountsData } from '@/hooks/use-session'
import { initAnalytics } from '@/lib/analytics'

initAnalytics()

const queryClient = new QueryClient()
forgetPreviousAccountsData(queryClient)
createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={queryClient}>
    <TooltipProvider>
      <BrowserRouter>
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
              <App />
            </SessionBoundary>
          </AnalyticsProvider>
        </ErrorBoundary>
      </BrowserRouter>
    </TooltipProvider>
  </QueryClientProvider>,
)
