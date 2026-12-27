import { useState, useEffect, Suspense } from 'react';
import PageDataGate from '@/components/PageDataGate';
import TwoStepReminder from '@/components/TwoStepReminder';
import { Link, Outlet, useLocation } from 'react-router-dom';
import { ChevronRight, Keyboard, LogOut, Menu, PanelLeftClose, Search } from 'lucide-react';
import { cn } from '@/lib/utils';
import { NAV_SECTIONS, findNavItem, isItemVisible } from '@/lib/nav';
import { useAuth } from '@/lib/auth';
import { useShortcuts } from '@/lib/shortcuts/ShortcutContext';
import CommandPalette from '@/components/CommandPalette';
import ShortcutCheatSheetModal from '@/components/ShortcutCheatSheetModal';
import { ThemeToggle } from '@/components/ThemeToggle';
import SupportButton from '@/components/SupportButton';
import SelfModeToggle from '@/components/SelfModeToggle';
import FloatingNotesWidget from '@/components/FloatingNotesWidget';
import DeveloperMaintenanceBanner from '@/components/DeveloperMaintenanceBanner';
import ScaleTopBarWidget from '@/components/ScaleTopBarWidget';
import { preloadRoute } from '@/lib/preload';
import SupportAnnouncements from '@/components/SupportAnnouncements';
import FestivalReminders from '@/components/FestivalReminders';
import UserNoteReminders from '@/components/UserNoteReminders';
import DispatchReminders from '@/components/DispatchReminders';
import SalesDuesReminders from '@/components/SalesDuesReminders';
import PurchaseOrderReminders from '@/components/PurchaseOrderReminders';
import { ReminderQueueProvider, remindersShownToday } from '@/components/ReminderQueue';
import { BrandMark } from '@/components/BrandLogo';

/** Route-transition placeholder - mirrors the destination page's shape
 *  (header + stat row + body) instead of a generic spinner, so the swap
 *  in feels instant and the layout doesn't jump once real content lands. */
function PageLoader() {
  return (
    <div className="space-y-7 animate-fade-in">
      <div className="flex items-start gap-4">
        <div className="hidden sm:block h-12 w-12 shrink-0 rounded-2xl shimmer" />
        <div className="min-w-0 space-y-2.5 pt-1">
          <div className="h-5 w-48 rounded-md shimmer" />
          <div className="h-3 w-72 rounded-md shimmer" />
        </div>
      </div>
      <div className="grid grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 gap-4 stagger">
        {Array.from({ length: 6 }).map((_, i) => (
          <div key={i} className="h-24 rounded-2xl border border-border shimmer" />
        ))}
      </div>
      <div className="h-96 rounded-2xl border border-border shimmer" />
    </div>
  );
}

function DeferredReminders({ userKey }: { userKey: string }) {
  const [ready, setReady] = useState(false);
  // Decided once, on mount: today's run-through has already been seen on this
  // browser, so a refresh (or hopping between pages) must not replay it. Held in
  // state so the stamp written while the queue is open cannot unmount it midway.
  const [seenToday] = useState(() => remindersShownToday(userKey));

  useEffect(() => {
    if (seenToday) return;
    // Delay reminder evaluation so the active page's primary data queries
    // have uncontended HTTP/1.1 socket bandwidth and finish loading first.
    const timer = setTimeout(() => setReady(true), 1500);
    return () => clearTimeout(timer);
  }, [seenToday]);

  if (seenToday || !ready) return null;

  return (
    <ReminderQueueProvider userKey={userKey}>
      <SupportAnnouncements />
      <FestivalReminders />
      <UserNoteReminders />
      <DispatchReminders />
      <SalesDuesReminders />
      <PurchaseOrderReminders />
    </ReminderQueueProvider>
  );
}

/** Below this the menu slides over the page instead of sitting beside it. */
const WIDE_SCREEN = '(min-width: 1024px)';

export default function Layout() {
  const { user, logout } = useAuth();
  const location = useLocation();

  const current = findNavItem(location.pathname);
  const crumbSection = current?.heading;
  const pageLabel = current?.item.label ?? 'RVP Industries';

  const [openSection, setOpenSection] = useState<string | null>(crumbSection ?? null);
  // However you got here - menu, search, shortcut or a link - show where you are.
  useEffect(() => {
    if (crumbSection) setOpenSection(crumbSection);
  }, [crumbSection, location.pathname]);
  const { toggleCommandPalette, toggleCheatSheet } = useShortcuts();
  const [sidebarOpen, setSidebarOpen] = useState(() => window.matchMedia(WIDE_SCREEN).matches);
  const toggle = (heading: string) => setOpenSection((prev) => (prev === heading ? null : heading));

  useEffect(() => {
    const onToggleSidebar = () => setSidebarOpen((prev) => !prev);
    window.addEventListener('rvp:toggle-sidebar', onToggleSidebar);
    return () => window.removeEventListener('rvp:toggle-sidebar', onToggleSidebar);
  }, []);

  // Turning a tablet or resizing the window: go back to that size's default.
  useEffect(() => {
    const wide = window.matchMedia(WIDE_SCREEN);
    const onChange = () => setSidebarOpen(wide.matches);
    wide.addEventListener('change', onChange);
    return () => wide.removeEventListener('change', onChange);
  }, []);

  // On a phone, choosing a page should show that page, not the menu over it.
  useEffect(() => {
    if (!window.matchMedia(WIDE_SCREEN).matches) setSidebarOpen(false);
  }, [location.pathname, location.search]);

  // Names the browser tab, so several open ERP tabs can be told apart.
  useEffect(() => {
    document.title = `${pageLabel} · RVP ERP`;
  }, [pageLabel]);

  const initials = (user?.name ?? 'U').slice(0, 2).toUpperCase();

  return (
    <div className="flex h-screen overflow-hidden">
      {/* One queue, one popup on screen at a time - mounted after initial route load */}
      <DeferredReminders key={user?.id ?? 'anon'} userKey={user?.id ?? 'anon'} />
      {sidebarOpen && (
        <div
          aria-hidden
          onClick={() => setSidebarOpen(false)}
          className="fixed inset-0 z-40 bg-black/50 lg:hidden"
        />
      )}
      <aside className={cn('w-64 max-w-[85vw] shrink-0 flex-col bg-sidebar text-sidebar-foreground border-r border-sidebar-border fixed inset-y-0 left-0 z-40 lg:relative lg:z-auto', sidebarOpen ? 'flex' : 'hidden')}>
        <div aria-hidden className="pointer-events-none absolute inset-0 bg-[radial-gradient(125%_40%_at_0%_0%,rgba(232,169,63,0.11),transparent_62%)]" />
        <div aria-hidden className="pointer-events-none absolute inset-0 bg-gradient-to-b from-white/[0.025] via-transparent to-black/25" />
        <div aria-hidden className="pointer-events-none absolute inset-y-0 right-0 w-px bg-gradient-to-b from-white/10 via-white/[0.04] to-transparent" />
        <div className="relative z-10 flex items-center gap-3 px-5 h-16 border-b border-sidebar-border shrink-0">
          <BrandMark className="h-9 w-9" />
          <div className="min-w-0 leading-tight">
            <div className="font-display font-semibold text-[15px] text-amber-50/95 truncate tracking-tight">RVP Industries</div>
            <div className="text-xs uppercase tracking-[0.16em] text-sidebar-foreground/55">Tamarind Seed Processing</div>
          </div>
          <button
            onClick={() => setSidebarOpen(false)}
            title="Close sidebar"
            aria-label="Close sidebar"
            className="ml-auto p-1.5 rounded-lg text-sidebar-foreground/60 hover:bg-sidebar-hover hover:text-white transition-colors shrink-0"
          >
            <PanelLeftClose className="h-4 w-4" />
          </button>
        </div>

        <p className="relative z-10 px-5 pt-5 pb-2 text-xs font-bold uppercase tracking-[0.2em] text-sidebar-foreground/55">
          Navigation
        </p>

        <nav className="relative z-10 flex-1 overflow-y-auto px-3 pb-4 space-y-0.5">
          {NAV_SECTIONS.map((section, i) => {
            const visibleItems = section.items.filter((it) => isItemVisible(it, user?.role));
            if (visibleItems.length === 0) return null;
            const isOpen = section.heading ? openSection === section.heading : true;
            return (
              <div key={section.heading ?? i}>
                {section.heading && (
                  <button
                    type="button"
                    onClick={() => toggle(section.heading!)}
                    aria-expanded={isOpen}
                    className={cn(
                      'group/h mt-1 w-full flex items-center gap-2 px-3 py-2 rounded-lg text-xs font-bold uppercase tracking-[0.14em] transition-colors',
                      isOpen
                        ? 'text-amber-200'
                        : 'text-sidebar-foreground/80 hover:text-white'
                    )}
                  >
                    <span className="flex-1 text-left">{section.heading}</span>
                    <span
                      className={cn(
                        'flex h-5 w-5 items-center justify-center rounded-md border transition-all duration-200',
                        isOpen
                          ? 'border-amber-400/45 bg-amber-400/15 text-amber-200'
                          : 'border-white/12 bg-white/[0.05] text-sidebar-foreground/70 group-hover/h:border-white/25 group-hover/h:text-white'
                      )}
                    >
                      <ChevronRight
                        className={cn('h-3.5 w-3.5 transition-transform duration-200', isOpen && 'rotate-90')}
                      />
                    </span>
                  </button>
                )}
                {isOpen && (
                  <div
                    className={cn(
                      'space-y-0.5',
                      section.heading &&
                        'relative ml-[1.15rem] mb-1 pl-3 border-l border-sidebar-border/80'
                    )}
                  >
                    {visibleItems.map((item) => {
                      const { to, label, icon: Icon } = item;
                      const isActive = item === current?.item;
                      return (
                        <Link
                          key={to}
                          to={to}
                          aria-current={isActive ? 'page' : undefined}
                          onMouseEnter={() => preloadRoute(to)}
                          onFocus={() => preloadRoute(to)}
                          className={cn(
                            'group relative flex items-center gap-3 rounded-lg px-3 py-2 text-[13px] transition-all duration-200',
                            isActive
                              ? 'bg-gradient-to-r from-amber-500/[0.2] to-transparent text-white font-bold shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]'
                              : 'text-sidebar-foreground/90 font-semibold hover:bg-white/[0.06] hover:text-white'
                          )}
                        >
                          {isActive && section.heading && (
                            <span className="absolute -left-3 top-1/2 -translate-y-1/2 h-5 w-[2.5px] rounded-full bg-[var(--sidebar-accent)] shadow-[0_0_12px_var(--sidebar-accent)]" />
                          )}
                          <Icon className={cn('h-4 w-4 shrink-0 transition-colors', isActive ? 'text-[var(--sidebar-accent)]' : 'text-sidebar-foreground/70 group-hover:text-white')} />
                          <span className="truncate">{label}</span>
                        </Link>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </nav>

        {/* User / logout */}
        <div className="relative z-10 border-t border-sidebar-border p-3 shrink-0">
          <div className="flex items-center gap-3 px-2 py-2 rounded-xl hover:bg-white/[0.03] transition-colors">
            <div className="h-9 w-9 rounded-full bg-gradient-to-br from-amber-500/80 to-amber-700/80 ring-1 ring-amber-300/20 flex items-center justify-center shrink-0">
              <span className="text-amber-50 text-xs font-bold">{initials}</span>
            </div>
            <div className="flex-1 min-w-0">
              <div className="text-white text-xs font-semibold truncate">{user?.name}</div>
              <div className="text-sidebar-foreground/55 text-xs truncate capitalize">{user?.role}</div>
            </div>
            <button
              onClick={logout}
              title="Logout"
              className="p-2 rounded-lg text-sidebar-foreground/60 hover:bg-rose-500/15 hover:text-rose-300 transition-colors"
            >
              <LogOut className="h-4 w-4" />
            </button>
          </div>
        </div>
      </aside>

      {/* ── Main ────────────────────────────────────────────── */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Topbar */}
        <header className="h-16 shrink-0 sticky top-0 z-30 flex items-center justify-between gap-2 px-3 sm:gap-4 sm:px-8 bg-card border-b border-border/80 shadow-[0_1px_0_color-mix(in_srgb,var(--card)_90%,transparent)]">
          <div className="flex items-center gap-2.5 min-w-0">
            {!sidebarOpen && (
              <button
                onClick={() => setSidebarOpen(true)}
                title="Open sidebar"
                aria-label="Open sidebar"
                className="self-center sm:-ml-2 sm:mr-1 p-2 rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground transition-colors shrink-0"
              >
                <Menu className="h-5 w-5" />
              </button>
            )}
            {/* Where you are, not what the page is called: the page's own header
                says that, and saying it twice only cost room. */}
            <span className="truncate text-xs font-semibold uppercase tracking-[0.16em] text-muted-foreground">
              {crumbSection ?? 'RVP Industries'}
            </span>
          </div>
          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            {/* Quick Command Palette Button */}
            <button
              type="button"
              onClick={toggleCommandPalette}
              className="hidden md:flex items-center gap-2 h-9 px-3 rounded-lg border border-border bg-card/60 text-muted-foreground hover:bg-accent hover:text-foreground transition-colors text-xs"
            >
              <Search className="h-3.5 w-3.5 text-muted-foreground" />
              <span className="hidden xl:inline">Search or Ctrl+K</span>
              <kbd className="ml-1.5 font-mono text-xs font-semibold px-1.5 py-0.5 rounded border border-border bg-muted/60 text-muted-foreground">
                Ctrl K
              </kbd>
            </button>

            {/* Keyboard Shortcuts Cheat Sheet Button */}
            <button
              type="button"
              title="Keyboard Shortcuts (?)"
              aria-label="Keyboard shortcuts reference"
              onClick={toggleCheatSheet}
              className="hidden sm:inline-flex h-9 w-9 items-center justify-center rounded-lg border border-border bg-card/60 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <Keyboard className="h-4 w-4" />
            </button>

            <DeveloperMaintenanceBanner />
            <SelfModeToggle />
            <ScaleTopBarWidget />
            <SupportButton pageLabel={pageLabel} />
            <ThemeToggle />
          </div>
        </header>

        <main className="flex-1 overflow-auto premium-bg">
          <div className="mx-auto max-w-7xl px-4 py-5 sm:px-8 sm:py-8 animate-fade-in">
            <TwoStepReminder />
            <PageDataGate>
              <Suspense fallback={<PageLoader />}>
                <Outlet />
              </Suspense>
            </PageDataGate>
          </div>
        </main>
      </div>
      <FloatingNotesWidget pageLabel={pageLabel} />
      <CommandPalette />
      <ShortcutCheatSheetModal />
    </div>
  );
}
