import { PanelLeftClose, PanelLeftOpen, PanelRightClose, PanelRightOpen } from "lucide-react";
import { useRef } from "react";
import { Button } from "../components/ui/button.js";
import { Tooltip } from "../components/ui/menu.js";
import { useColumnKey } from "../keys.js";
import { useStoredChoice } from "../lib/stored-choice.js";

// A column beside the page that its owner can collapse: the second column of Tasks and Settings (design
// 09-dashboard-shell) and the Chat page's recent chats (design 09-dashboard-chat). A page has one at most, so ⌘B is its.

export interface SideColumn {
  collapsed: boolean;
  toggle: () => void;
}

/**
 * Whether the column is collapsed, kept in this browser under `key` and read before the first render, so a reload never
 * shows it open first. Until the owner chooses it is open when `open` is, which may follow the window's width.
 */
export function useSideColumn(key: string, open = true): SideColumn {
  const [state, choose] = useStoredChoice<"open" | "collapsed" | "unset">(key, ["open", "collapsed"], "unset");
  const collapsed = state === "unset" ? !open : state === "collapsed";
  return { collapsed, toggle: () => choose(collapsed ? "open" : "collapsed") };
}

const ICONS = { left: [PanelLeftClose, PanelLeftOpen], right: [PanelRightClose, PanelRightOpen] } as const;

/**
 * The column's toggle, at its own top edge. Render the one Button in both states, so the focus stays on it. Its name is
 * the column's, the same in both (`aria-expanded` says which); `title`, its tooltip with ⌘B, says what a press does. While
 * it is on the page ⌘B presses it. A collapse takes the focus out of the column it hides, to the toggle.
 */
export function SideToggle({ side, column, name, title, controls }: {
  side: keyof typeof ICONS;
  column: SideColumn;
  name: string;
  title: string;
  /** The id of what collapses; it stays in the page while collapsed. */
  controls: string;
}) {
  const Icon = ICONS[side][column.collapsed ? 1 : 0];
  const button = useRef<HTMLButtonElement>(null);
  const toggle = () => {
    if (document.getElementById(controls)?.contains(document.activeElement)) button.current?.focus();
    column.toggle();
  };
  useColumnKey(toggle);
  return (
    <Tooltip text={title} shortcut="⌘B" placement="bottom" align={(side === "left") === column.collapsed ? "start" : "end"} className="ml-auto shrink-0">
      <Button ref={button} variant="ghost" size="icon" aria-label={name} aria-expanded={!column.collapsed} aria-controls={controls} aria-keyshortcuts="Meta+B" onClick={toggle}>
        <Icon aria-hidden className="size-4" />
      </Button>
    </Tooltip>
  );
}
