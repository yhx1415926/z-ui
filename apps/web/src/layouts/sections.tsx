import { useTranslation } from 'react-i18next';
import { Link, useLocation } from 'react-router';

/**
 * Pages that share one sidebar entry and switch in the title: 流水 | 导入, 账单 | 信用卡还款.
 * Each keeps its own URL, so existing links (reminders, bookmarks) still land on it.
 */
export const SECTIONS = {
  ledger: [
    { path: '/transactions', label: 'nav.transactions' },
    { path: '/import', label: 'nav.import' },
  ],
  bills: [
    { path: '/bills', label: 'nav.bills' },
    { path: '/statements', label: 'nav.statements' },
  ],
} as const;

/** Sidebar entry a page belongs to: '/import' → '/transactions'. */
export function sectionRoot(path: string): string {
  for (const items of Object.values(SECTIONS)) if (items.some((x) => x.path === path)) return items[0].path;
  return path;
}

/** The page title as tabs of its section; the current page is the heading. */
export function SectionTabs({ section }: { section: keyof typeof SECTIONS }) {
  const { t } = useTranslation();
  const { pathname } = useLocation();
  return (
    <span className="section-tabs" role="tablist">
      {SECTIONS[section].map((x) => {
        const active = pathname === x.path;
        return (
          <Link key={x.path} to={x.path} role="tab" aria-selected={active} className={active ? 'active' : undefined}>
            {t(x.label)}
          </Link>
        );
      })}
    </span>
  );
}
