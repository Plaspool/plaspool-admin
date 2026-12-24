import { Plus, Trash2, X } from 'lucide-react';
import { EVIDENCE_KEY_PATTERN, type EvidenceField } from '../data/promotions';
import { SelectField, TextField, Checkbox } from '../ui/Field';
import { Button } from '../ui/primitives';

/**
 * The evidence-question builder, shared by the wizard and by the programme page.
 *
 * It lives in its own file because the two screens edit the SAME JSONB column and a
 * duplicated builder is how one of them ends up writing a shape the other refuses. The
 * validation rules are exported alongside the control (`evidenceProblems`) for the same
 * reason: `routes.ts#EVIDENCE_FIELD` is the truth, and the two forms should state it
 * identically rather than paraphrase it twice.
 *
 * ── WHY THE SLUG LEADS THE ROW ─────────────────────────────────────────────
 * `key` is what an applicant's answer is stored under, so it outlives the wording.
 * Relabelling a question is free — old answers stay readable under the old label.
 * Re-keying it orphans every answer already given, which is why the field is called
 * "internal name" rather than being tucked behind a disclosure, and why a duplicate is
 * reported as loudly as a malformed one.
 */

/** `routes.ts#EVIDENCE_FIELDS` caps the array at twelve. */
export const EVIDENCE_MAX = 12;

const KIND_LABEL: Record<EvidenceField['kind'], string> = {
  text: 'Short text',
  textarea: 'Paragraph',
  link: 'A link',
  email: 'An email address',
};

/**
 * Every reason the set of questions cannot be saved, as sentences.
 *
 * Returns a LIST rather than the first problem because the builder shows one error line
 * for the whole block: a reviewer who fixes the name and then discovers a second
 * unlabelled question loses more time than they save.
 */
export function evidenceProblems(fields: EvidenceField[]): string[] {
  const out: string[] = [];
  if (fields.length > EVIDENCE_MAX) {
    out.push(`${EVIDENCE_MAX} questions is the most a programme can ask.`);
  }
  const seen = new Set<string>();
  fields.forEach((f, i) => {
    if (!EVIDENCE_KEY_PATTERN.test(f.key)) {
      out.push(
        `Question ${i + 1}: the internal name must be 2–40 characters, starting with a lowercase letter (letters, numbers and _ after that).`,
      );
    }
    if (!f.label.trim()) out.push(`Question ${i + 1}: write the wording the applicant sees.`);
    if (seen.has(f.key)) out.push(`Two questions are stored under “${f.key}”. Give them different names.`);
    seen.add(f.key);
  });
  return out;
}

export function EvidenceBuilder({
  fields,
  onChange,
  error,
  addLabel = 'Add a question',
}: {
  fields: EvidenceField[];
  onChange: (next: EvidenceField[]) => void;
  error?: string | null;
  /** The programme page calls it "Add a field" because there the questions are the
   *  paperwork an application arrives with, not a step being filled in. */
  addLabel?: string;
}) {
  const patch = (i: number, next: Partial<EvidenceField>) =>
    onChange(fields.map((f, j) => (j === i ? { ...f, ...next } : f)));

  return (
    <div className="po__evid">
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'baseline' }}>
        <span className="field__label">What must they show you?</span>
        {fields.length < EVIDENCE_MAX ? (
          <Button
            onClick={() => onChange([...fields, { key: '', label: '', kind: 'text', required: true }])}
          >
            <Plus aria-hidden="true" />
            {addLabel}
          </Button>
        ) : null}
      </div>
      <p className="muted" style={{ margin: 0, fontSize: 'var(--t-sm)' }}>
        Ask for what a decision actually needs. Every answer is stored under the question's
        internal name, so reword a label freely — renaming the name orphans the answers already
        given.
      </p>
      {fields.map((f, i) => (
        <div className="po__evid-row" key={i}>
          <TextField
            label="Internal name"
            value={f.key}
            autoCapitalize="none"
            spellCheck={false}
            className="input mono"
            placeholder="school"
            onChange={(e) => patch(i, { key: e.target.value })}
          />
          <TextField
            label="Question wording"
            value={f.label}
            placeholder="School, club or class name"
            onChange={(e) => patch(i, { label: e.target.value })}
          />
          <SelectField
            label="Answer"
            value={f.kind}
            onChange={(e) => patch(i, { kind: e.target.value as EvidenceField['kind'] })}
          >
            {(Object.keys(KIND_LABEL) as EvidenceField['kind'][]).map((k) => (
              <option key={k} value={k}>
                {KIND_LABEL[k]}
              </option>
            ))}
          </SelectField>
          {/* `Checkbox` renders its own `<label>`, so the cell around it is a `<span>`:
              a label inside a label is not a second control, it is a second click target
              for the first. */}
          <span className="po__evid-keep">
            <Checkbox
              label="Required"
              checked={f.required}
              onChange={(required) => patch(i, { required })}
            />
          </span>
          <span className="po__evid-keep">
            <Button
              iconOnly
              aria-label={`Remove question ${i + 1}`}
              onClick={() => onChange(fields.filter((_, j) => j !== i))}
            >
              <Trash2 aria-hidden="true" />
            </Button>
          </span>
        </div>
      ))}
      {fields.length === 0 ? (
        <p className="muted" style={{ margin: 0, fontSize: 'var(--t-sm)' }}>
          No questions means an application is just an email address. Fine for a goodwill
          programme where a name is proof enough; add one if approval needs evidence.
        </p>
      ) : null}
      {error ? (
        <span className="field__error">
          <X aria-hidden="true" /> {error}
        </span>
      ) : null}
    </div>
  );
}
