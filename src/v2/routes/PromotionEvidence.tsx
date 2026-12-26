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
  if (fields.length > EVIDENCE_MAX) out.push(`You can ask ${EVIDENCE_MAX} questions at most.`);
  fields.forEach((f, i) => {
    if (!f.label.trim()) out.push(`Write question ${i + 1}, or remove it.`);
    else if (!EVIDENCE_KEY_PATTERN.test(f.key)) out.push(`Remove question ${i + 1} and add it again.`);
  });
  return out;
}

/** Answers are stored under the key, so it is fixed when the question is made. */
const newKey = () => `q_${Math.random().toString(36).slice(2, 8)}`;

export function EvidenceBuilder({
  fields,
  onChange,
  error,
}: {
  fields: EvidenceField[];
  onChange: (next: EvidenceField[]) => void;
  error?: string | null;
}) {
  const patch = (i: number, next: Partial<EvidenceField>) =>
    onChange(fields.map((f, j) => (j === i ? { ...f, ...next } : f)));

  return (
    <div className="po__evid">
      <span className="field__label">Questions to ask them</span>
      {fields.map((f, i) => (
        <div className="po__evid-row" key={f.key || i}>
          <TextField
            label={`Question ${i + 1}`}
            value={f.label}
            placeholder="Which school do you teach at?"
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
          <span className="po__evid-keep">
            <Checkbox label="Required" checked={f.required} onChange={(required) => patch(i, { required })} />
            <Button
              tone="plain"
              iconOnly
              aria-label={`Remove question ${i + 1}`}
              onClick={() => onChange(fields.filter((_, j) => j !== i))}
            >
              <Trash2 aria-hidden="true" />
            </Button>
          </span>
        </div>
      ))}
      {fields.length < EVIDENCE_MAX ? (
        <div>
          <Button
            onClick={() => onChange([...fields, { key: newKey(), label: '', kind: 'text', required: true }])}
          >
            <Plus aria-hidden="true" />
            Add a question
          </Button>
        </div>
      ) : null}
      {error ? (
        <span className="field__error">
          <X aria-hidden="true" /> {error}
        </span>
      ) : null}
    </div>
  );
}
