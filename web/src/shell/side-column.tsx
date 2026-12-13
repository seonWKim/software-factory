import { PanelLeftClose, PanelLeftOpen, PanelRightClose, PanelRightOpen } from "lucide-react";
import { Button } from "../components/ui/button.js";
import { useStoredChoice } from "../lib/stored-choice.js";

// A column at the window's side that its owner can collapse from 1024px up: the sidebar (design 09-dashboard-shell) and
// the Chat page's recent chats (design 09-dashboard-chat). The page decides what a collapsed column still shows.

export interface SideColumn {
  collapsed: boolean;
  toggle: () => void;
}

/** Whether the column is collapsed, kept in this browser under `key` and read before the first render, so a reload never shows it open first. */
export function useSideColumn(key: string): SideColumn {
  const [state, choose] = useStoredChoice(key, ["open", "collapsed"], "open");
  const collapsed = state === "collapsed";
  return { collapsed, toggle: () => choose(collapsed ? "open" : "collapsed") };
}

const ICONS = { left: [PanelLeftClose, PanelLeftOpen], right: [PanelRightClose, PanelRightOpen] } as const;

/**
 * The column's toggle, at its own top edge. Render the one Button in both states, so the focus stays on it. Its name is
 * the column's, the same in both (`aria-expanded` says which); `title` says what a press does.
 */
export function SideToggle({ side, column, name, title, controls, shortcut, className }: {
  side: keyof typeof ICONS;
  column: SideColumn;
  name: string;
  title: string;
  /** The id of what collapses; it stays in the page while collapsed. */
  controls: string;
  shortcut?: string;
  className?: string;
}) {
  const Icon = ICONS[side][column.collapsed ? 1 : 0];
  return (
    <Button variant="ghost" size="icon" aria-label={name} title={title} aria-expanded={!column.collapsed} aria-controls={controls} aria-keyshortcuts={shortcut} onClick={column.toggle} className={className}>
      <Icon aria-hidden className="size-4" />
    </Button>
  );
}
