import { useCallback, useEffect, useState } from 'react';
import { Badge, Button, Card, CardHeader, Field } from '../components/ui';
import { ApiError, api } from '../lib/api';
import { formatApiError, formatDateTime, type Locale, type Messages } from '../lib/i18n';
import { canEditDesign, designCssExcerpt } from '../lib/websites';
import type {
  Role,
  WebsiteDesignCheck,
  WebsiteDesignFile,
  WebsiteDesignSpec,
  WebsiteDesignSpecSummary,
} from '../lib/types';

export interface WebsiteDesignCardProps {
  siteId: string;
  role: Role;
  locale: Locale;
  messages: Messages;
  onBuildQueued: () => void;
}

/** Limits mirror the API; the counter shows how much room is left. */
const LIMITS = { product_md: 16 * 1024, design_md: 64 * 1024, design_json: 128 * 1024 } as const;

interface Artifacts {
  product_md: string;
  design_md: string;
  design_json: string;
}

const EMPTY: Artifacts = { product_md: '', design_md: '', design_json: '' };

/**
 * The design card of one website.
 *
 * Stage A takes a finished Impeccable spec: three textareas, a check that runs
 * before anything is stored, and a version list. Every build names the version
 * it renders, so an approval always refers to a design the client has seen.
 */
export function WebsiteDesignCard({
  siteId,
  role,
  locale,
  messages,
  onBuildQueued,
}: WebsiteDesignCardProps) {
  const [versions, setVersions] = useState<WebsiteDesignSpecSummary[]>([]);
  const [selected, setSelected] = useState<WebsiteDesignSpec | null>(null);
  const [artifacts, setArtifacts] = useState<Artifacts>(EMPTY);
  const [check, setCheck] = useState<WebsiteDesignCheck | null>(null);
  const [files, setFiles] = useState<WebsiteDesignFile[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const editable = canEditDesign(role);

  const loadVersions = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const list = await api.websiteDesignSpecs(siteId, signal);
        setVersions(list.items);
      } catch (err) {
        if (signal?.aborted === true) return;
        setError(formatApiError(err, locale));
      }
    },
    [siteId, locale],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadVersions(controller.signal);
    return () => controller.abort();
  }, [loadVersions]);

  async function selectVersion(specId: string): Promise<void> {
    setBusy('select');
    setError(null);
    setFeedback(null);
    try {
      const [spec, fileList] = await Promise.all([
        api.websiteDesignSpec(siteId, specId),
        api.websiteDesignFiles(siteId, specId),
      ]);
      setSelected(spec);
      setFiles(fileList);
      setArtifacts({
        product_md: spec.product_md,
        design_md: spec.design_md,
        design_json: spec.design_json,
      });
      setCheck(null);
    } catch (err) {
      setError(formatApiError(err, locale));
    } finally {
      setBusy(null);
    }
  }

  async function handleValidate(): Promise<void> {
    setBusy('validate');
    setError(null);
    setFeedback(null);
    try {
      const result = await api.validateWebsiteDesignSpec(siteId, artifacts);
      setCheck(result);
      setFeedback(messages.websites.designValid(Object.keys(result.tokens.light).length));
      setSelected(null);
      setFiles([]);
    } catch (err) {
      // A rejected spec is the normal case here, so the message belongs to the
      // form and not to the page: the person has to fix exactly these fields.
      setCheck(null);
      setError(formatApiError(err, locale));
    } finally {
      setBusy(null);
    }
  }

  async function handleSave(): Promise<void> {
    setBusy('save');
    setError(null);
    setFeedback(null);
    try {
      const saved = await api.saveWebsiteDesignSpec(siteId, artifacts);
      setFeedback(messages.websites.designCreated(saved.version));
      await loadVersions();
      await selectVersion(saved.id);
    } catch (err) {
      setError(formatApiError(err, locale));
    } finally {
      setBusy(null);
    }
  }

  async function handleBuild(): Promise<void> {
    if (!selected) return;
    setBusy('build');
    setError(null);
    setFeedback(null);
    try {
      const build = await api.queueWebsiteBuild(siteId, selected.id);
      void build;
      setFeedback(messages.websites.designBuildQueued(selected.version));
      onBuildQueued();
    } catch (err) {
      setError(formatApiError(err, locale));
    } finally {
      setBusy(null);
    }
  }

  async function handleExamples(): Promise<void> {
    if (!selected) return;
    setBusy('examples');
    setError(null);
    setFeedback(null);
    try {
      const result = await api.createWebsiteDesignExamples(siteId, selected.id);
      setFeedback(
        result.created.length === 0
          ? messages.websites.designExamplesNone
          : messages.websites.designExamplesCreated(result.created.length),
      );
    } catch (err) {
      setError(formatApiError(err, locale));
    } finally {
      setBusy(null);
    }
  }

  async function handleDelete(specId: string): Promise<void> {
    setBusy('delete');
    setError(null);
    setFeedback(null);
    try {
      await api.deleteWebsiteDesignSpec(siteId, specId);
      if (selected?.id === specId) {
        setSelected(null);
        setFiles([]);
        setArtifacts(EMPTY);
      }
      await loadVersions();
    } catch (err) {
      // 409 is the answer for a version a build refers to; it is expected and
      // says exactly why nothing happened.
      if (err instanceof ApiError && err.status === 409) {
        setError(messages.websites.designDeleteBlocked);
      } else {
        setError(formatApiError(err, locale));
      }
    } finally {
      setBusy(null);
    }
  }

  const cssFile = files.find((file) => file.path.endsWith('design.css'));

  return (
    <Card>
      <CardHeader
        title={messages.websites.designTitle}
        meta={messages.websites.designHint}
        actions={
          selected ? (
            <Badge tone="accent">{messages.websites.designVersion(selected.version)}</Badge>
          ) : undefined
        }
      />
      <div className="sf-card-body">
        {feedback ? (
          <div className="sf-alert sf-alert-good" role="status">
            <span>{feedback}</span>
          </div>
        ) : null}
        {error ? (
          <div className="sf-alert sf-alert-bad" role="alert">
            <span>{error}</span>
          </div>
        ) : null}

        {editable ? (
          <div className="sf-design-form">
            <Field
              label={messages.websites.designProductLabel}
              hint={messages.websites.designChars(artifacts.product_md.length, LIMITS.product_md)}
              htmlFor="sf-design-product"
            >
              <textarea
                id="sf-design-product"
                className="sf-input sf-textarea"
                rows={6}
                value={artifacts.product_md}
                maxLength={LIMITS.product_md}
                disabled={busy !== null}
                onChange={(event) =>
                  setArtifacts((current) => ({ ...current, product_md: event.target.value }))
                }
              />
            </Field>
            <Field
              label={messages.websites.designMdLabel}
              hint={messages.websites.designChars(artifacts.design_md.length, LIMITS.design_md)}
              htmlFor="sf-design-md"
            >
              <textarea
                id="sf-design-md"
                className="sf-input sf-textarea"
                rows={10}
                value={artifacts.design_md}
                maxLength={LIMITS.design_md}
                disabled={busy !== null}
                onChange={(event) =>
                  setArtifacts((current) => ({ ...current, design_md: event.target.value }))
                }
              />
            </Field>
            <Field
              label={messages.websites.designJsonLabel}
              hint={messages.websites.designChars(artifacts.design_json.length, LIMITS.design_json)}
              htmlFor="sf-design-json"
            >
              <textarea
                id="sf-design-json"
                className="sf-input sf-textarea"
                rows={10}
                value={artifacts.design_json}
                maxLength={LIMITS.design_json}
                disabled={busy !== null}
                onChange={(event) =>
                  setArtifacts((current) => ({ ...current, design_json: event.target.value }))
                }
              />
            </Field>
            <div className="sf-card-foot">
              <Button
                variant="secondary"
                disabled={busy !== null || artifacts.design_json.trim().length === 0}
                onClick={() => void handleValidate()}
              >
                {busy === 'validate'
                  ? messages.websites.designValidating
                  : messages.websites.designValidate}
              </Button>
              <Button
                variant="primary"
                disabled={busy !== null || check === null}
                title={check === null ? messages.websites.designEmpty : undefined}
                onClick={() => void handleSave()}
              >
                {busy === 'save' ? messages.websites.designSaving : messages.websites.designSave}
              </Button>
            </div>
            {check && check.problems.length > 0 ? (
              <div>
                <p className="sf-card-text">{messages.websites.designProblems}</p>
                <ul className="sf-design-problems">
                  {check.problems.map((problem) => (
                    <li key={problem}>{problem}</li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        ) : null}

        {selected ? (
          <div className="sf-design-selected">
            <div className="sf-card-foot">
              <Button
                variant="secondary"
                disabled={busy !== null}
                onClick={() => void handleBuild()}
              >
                {busy === 'build'
                  ? messages.websites.designBuilding
                  : messages.websites.designBuild}
              </Button>
              <Button
                variant="ghost"
                disabled={busy !== null}
                onClick={() => void handleExamples()}
              >
                {messages.websites.designExamples}
              </Button>
            </div>
            {cssFile ? (
              <div>
                <p className="sf-card-text">{messages.websites.designFilesHint}</p>
                <p className="sf-design-path numeric">{cssFile.path}</p>
                <pre className="sf-design-code">{designCssExcerpt(cssFile.content)}</pre>
              </div>
            ) : null}
          </div>
        ) : null}

        <div className="sf-design-versions">
          <p className="sf-card-text">{messages.websites.designVersions}</p>
          {versions.length === 0 ? (
            <p className="sf-card-text">{messages.websites.designVersionsEmpty}</p>
          ) : (
            <ul className="sf-design-version-list">
              {versions.map((version) => (
                <li key={version.id} className="sf-design-version-row">
                  <button
                    type="button"
                    className="sf-design-version-open"
                    disabled={busy !== null}
                    onClick={() => void selectVersion(version.id)}
                  >
                    <span className="numeric">{version.version}</span>
                    <span>{messages.websites.designSourceLabels[version.source]}</span>
                    <span className="numeric">{formatDateTime(version.created_at, locale)}</span>
                  </button>
                  {editable ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={busy !== null}
                      onClick={() => void handleDelete(version.id)}
                    >
                      {messages.websites.designDelete}
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </Card>
  );
}
