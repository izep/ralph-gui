export const PROMPT_NAMES = [
  { key: "plan-prompt.md", label: "Plan" },
  { key: "dev-prompt.md", label: "Dev" },
  { key: "qa-prompt.md", label: "QA" },
] as const;

export function promptLabel(key: string): string {
  return PROMPT_NAMES.find((p) => p.key === key)?.label ?? key;
}

export function PromptsSection({
  repoLocked,
  activePrompt,
  onActivePromptChange,
  localPrompt,
  onLocalPromptChange,
  promptDirty,
  onSavePrompt,
  onResetPrompt,
  onRestoreDefaultPrompt,
  isRunning,
  promptRestored,
  suppressHeader,
}: {
  repoLocked: boolean;
  activePrompt: string;
  onActivePromptChange: (key: string) => void;
  localPrompt: string;
  onLocalPromptChange: (v: string) => void;
  promptDirty?: boolean;
  onSavePrompt: () => void;
  onResetPrompt?: () => void;
  onRestoreDefaultPrompt?: () => void;
  isRunning?: boolean;
  promptRestored?: boolean;
  suppressHeader?: boolean;
}) {
  return (
    <section className="control-panel__section">
      {!suppressHeader && <h3>Prompts</h3>}
      {repoLocked && (
        <p className="cp-hint">Set Repository first to edit prompts.</p>
      )}
      <fieldset className="cp-fieldset" disabled={repoLocked}>
        <p className="cp-hint">
          Edit the prompts used for each loop phase. Saved to the target repo's ralph/ folder.
          Changes apply on the next iteration. Reset to default restores the built-in prompt.
        </p>
        <div className="cp-tabs">
          {PROMPT_NAMES.map((p) => (
            <button
              key={p.key}
              className={`cp-tab ${activePrompt === p.key ? "cp-tab--active" : ""}`}
              onClick={() => onActivePromptChange(p.key)}
            >
              {p.label}
            </button>
          ))}
        </div>
        <textarea
          className="cp-textarea cp-textarea--mono"
          rows={12}
          aria-label={`${promptLabel(activePrompt)} prompt`}
          value={localPrompt}
          onChange={(e) => onLocalPromptChange(e.target.value)}
        />
        <div className="section-footer">
          <button
            className="cp-btn cp-btn--secondary"
            onClick={onResetPrompt}
            disabled={!promptDirty}
            type="button"
          >
            Reset
          </button>
          <button
            className="cp-btn cp-btn--secondary"
            onClick={onRestoreDefaultPrompt}
            disabled={isRunning}
            type="button"
          >
            {promptRestored ? "Reset!" : "Reset to default"}
          </button>
          <button
            className="cp-btn"
            onClick={onSavePrompt}
            disabled={!promptDirty}
            type="button"
          >
            {`Save ${PROMPT_NAMES.find((p) => p.key === activePrompt)?.label} Prompt`}
          </button>
        </div>
      </fieldset>
    </section>
  );
}
