import { useState } from "react";
import { SANDBOX_OFF } from "../../../../src/core/health-check.js";
import { Dialog } from "../../components/ui/dialog.js";
import { LINK_CLASS } from "../../components/ui/link-style.js";
import { t } from "../../i18n/index.js";
import { Link } from "../../nav.js";
import { BASE } from "../../pages.js";

export type ModeTarget = "auto" | "manual";

/**
 * The one confirmation before the mode changes (design 09-dashboard-settings, 2026-11-22): the Settings Mode switch
 * and "Turn auto back on" (Settings' auto-stop note and the alarm row in Needs you) open it. Nothing is written until
 * Confirm; Cancel, Escape and the backdrop write nothing. A refused write keeps it open with the server's reason and
 * the confirm disabled; it is the only place the refusal shows (design 09-dashboard-settings, 2026-12-02). Only a
 * refusal of this dialog's own send shows, so a closed dialog reopens clean. The OS sandbox refusal is Health's one
 * sentence (SANDBOX_OFF) with one link to Health, where the install help is.
 */
export function ModeDialog({ to, busy, error, onConfirm, onClose }: { to: ModeTarget; busy: boolean; error: string | null; onConfirm: () => void; onClose: () => void }) {
  const auto = to === "auto";
  const [sent, setSent] = useState(false);
  const refusal = sent ? error : null;
  const sandbox = refusal === SANDBOX_OFF;
  return (
    <Dialog
      title={t(auto ? "settings.modeConfirmAutoTitle" : "settings.modeConfirmManualTitle")}
      consequence={t(auto ? "settings.modeAutoHint" : "settings.modeLineManual")}
      confirmLabel={t(auto ? "settings.modeConfirmAuto" : "settings.modeConfirmManual")}
      confirmDisabled={busy || refusal !== null}
      error={sandbox ? null : refusal}
      onConfirm={() => {
        setSent(true);
        onConfirm();
      }}
      onClose={onClose}
    >
      {sandbox && (
        <p role="alert" className="text-sm text-pretty break-words text-pill-bad-fg">
          {SANDBOX_OFF}{" "}
          <Link href={`${BASE}health`} className={LINK_CLASS}>
            {t("settings.modeSandboxInstall")}
          </Link>
        </p>
      )}
    </Dialog>
  );
}
