import type { AgentsHomeView } from "../api.js";
import { Disclosure } from "../components/ui/disclosure.js";
import { LINK_CLASS } from "../components/ui/link-style.js";
import { Notice } from "../components/ui/notice.js";
import { t } from "../i18n/index.js";

// The agents home the Rules page (ledger off) and the Settings Turn on dialog both render: the home in use and its check,
// as one plain line (ok or warn). The path and the missing file are behind Details, not in the page until it opens.
// There is no choice of home: Turn on stores the plugin name only (docs/design/08-settings.md).

export function AgentsHomePicker({ home, setupUrl }: { home: AgentsHomeView & { homes?: AgentsHomeView[] }; setupUrl?: string | undefined }) {
  const missing = home.missing !== null;
  return (
    <div data-home className="space-y-2">
      <div data-home-check>
        <Notice tone={missing ? "warn" : "ok"}>
          <div className="space-y-1">
            <p>
              {t(missing ? "rules.homeMissingFile" : "rules.homeOk")}
              {missing && setupUrl && (
                <>
                  {" "}
                  <a href={setupUrl} target="_blank" rel="noopener noreferrer" data-setup-link className={LINK_CLASS}>
                    {t("rules.setupLink")}
                  </a>
                </>
              )}
            </p>
            <Disclosure lazy summary={t("rules.details")} summaryTone={missing ? "text-pill-warn-fg" : undefined}>
              <div className="space-y-1">
                <p className="break-all">{t(missing ? "rules.homeMissingPath" : "rules.homeOkPath", { path: home.path })}</p>
                {missing && <p data-raw className="font-mono">{t("rules.homeMissingDetail", { file: home.missing ?? "" })}</p>}
              </div>
            </Disclosure>
          </div>
        </Notice>
      </div>
    </div>
  );
}
