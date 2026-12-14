import { type ComponentProps, useState } from "react";
import { systemChoosePath } from "../../api/generated.js";
import { t } from "../../i18n/index.js";
import { cn } from "../../lib/cn.js";
import { Button } from "./button.js";
import { Input } from "./input.js";

/**
 * A folder path field with a "Choose folder…" Button beside it (components.md, PathInput). The button, and a click on an
 * empty field, ask the server's system.choose-path capability for a folder; a filled field is only typed into. The
 * answer { path } fills the field; { cancelled } and a failed or busy (409) call leave it; { unsupported } hides the
 * button for good and leaves the field typed. Nothing is asked on load. `start` is sent only for an absolute value.
 */
export function PathInput({ token, value, onValueChange, disabled, ...props }: Omit<ComponentProps<typeof Input>, "value" | "onChange"> & {
  token: string;
  value: string;
  onValueChange: (value: string) => void;
}) {
  const [asking, setAsking] = useState(false);
  const [unsupported, setUnsupported] = useState(false);

  const choose = async () => {
    if (asking || unsupported) return;
    setAsking(true);
    try {
      const r = await systemChoosePath(token, value.startsWith("/") ? { kind: "folder", start: value } : { kind: "folder" });
      if (!r.ok) return;
      if (r.value.unsupported === true) setUnsupported(true);
      else if (typeof r.value.path === "string" && r.value.path !== "") onValueChange(r.value.path);
    } catch {
      // A failed call leaves the field as it was.
    } finally {
      setAsking(false);
    }
  };

  return (
    <div className="flex min-w-0 gap-2">
      <Input
        {...props}
        value={value}
        disabled={disabled}
        onChange={(e) => onValueChange(e.currentTarget.value)}
        onClick={(e) => {
          props.onClick?.(e);
          if (value === "" && !disabled) void choose();
        }}
        className={cn("grow", props.className)}
      />
      {!unsupported && (
        <Button variant="secondary" className="shrink-0" disabled={disabled || asking} onClick={() => void choose()}>
          {t("settings.contextsChooseFolder")}
        </Button>
      )}
    </div>
  );
}
