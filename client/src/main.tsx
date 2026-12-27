import React from 'react';
import ReactDOM from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ThemeProvider } from 'next-themes';
import { Toaster } from '@/components/ui/sonner';
import { ConfirmHost } from '@/components/ConfirmHost';
import { AuthProvider } from '@/lib/auth';
import { installErrorCapture } from '@/lib/errorLog';
import App from './App';
import '@fontsource-variable/hanken-grotesk';
import '@fontsource-variable/fraunces';
import '@fontsource-variable/geist-mono';
// Indian-language faces for statements; only downloaded when such text is shown.
import '@fontsource-variable/anek-telugu';
import '@fontsource-variable/anek-tamil';
import '@fontsource-variable/anek-malayalam';
import '@fontsource-variable/anek-kannada';
import './index.css';

// Installed before render so errors thrown during the very first paint are
// still captured for a support ticket.
installErrorCapture();

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // Mutations invalidate the keys they touch, so served-from-cache data
      // stays fresh; this just stops every page revisit from re-fetching and
      // flashing a spinner. Revisits within the window render instantly.
      staleTime: 60_000,
      // A broken/missing endpoint shouldn't hang a page for ~7s of backoff.
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
});

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <ThemeProvider attribute="class" defaultTheme="light" enableSystem={false} disableTransitionOnChange>
        <AuthProvider>
          <App />
          <ConfirmHost />
          <Toaster richColors position="top-center" />
        </AuthProvider>
      </ThemeProvider>
    </QueryClientProvider>
  </React.StrictMode>
);
