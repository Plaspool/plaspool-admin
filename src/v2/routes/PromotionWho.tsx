import { Users } from 'lucide-react';
import { Link } from 'react-router-dom';
import type { Audience } from '../../data/api-marketing';
import { KIND_COPY } from '../../routes/marketing/audience-kinds';
import {
  COOLDOWN_DAYS_MAX,
  type EvidenceField,
  type PromotionJoinMode,
  type PromotionReapplyPolicy,
} from '../data/promotions';
import { reachWords, useReach } from '../data/launch';
import { Segmented, SelectField, TextField } from '../ui/Field';
import { EvidenceBuilder } from './PromotionEvidence';

export interface WhoValue {
  audienceId: string;
  joinMode: PromotionJoinMode;
  evidence: EvidenceField[];
  reapplyPolicy: PromotionReapplyPolicy;
  cooldown: string;
}

const JOIN_HINT: Record<PromotionJoinMode, string> = {
  staff: 'You add people on the Members page.',
  apply: 'You approve each request. The shop has no join button yet, so add people yourself for now.',
  auto: 'No approval needed. The shop has no join button yet, so add people yourself for now.',
};

export function WhoFields({
  value,
  audiences,
  loadError,
  paysReward,
  errors,
  onChange,
}: {
  value: WhoValue;
  audiences: Audience[];
  loadError: string | null;
  paysReward: boolean;
  errors: { evidence?: string | null; cooldown?: string | null };
  onChange: (patch: Partial<WhoValue>) => void;
}) {
  const picked = value.audienceId === '' ? null : audiences.find((a) => a.id === value.audienceId) ?? null;
  const reach = useReach();
  const size = picked ? reachWords(picked, reach) : null;
  const joining = picked?.kind !== 'everyone' || paysReward || Boolean(errors.evidence || errors.cooldown);

  return (
    <>
      <div className="stack stack--tight">
        <SelectField
          label="Audience"
          value={value.audienceId}
          onChange={(e) => onChange({ audienceId: e.target.value })}
        >
          <option value="">Only members</option>
          {audiences.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
              {reach?.audiences[a.id] === undefined ? '' : ` (${reach.audiences[a.id]!.toLocaleString('en-NG')})`}
            </option>
          ))}
          {value.audienceId !== '' && picked === null ? (
            <option value={value.audienceId}>Audience not found</option>
          ) : null}
        </SelectField>
        {size ? (
          <span className="reach">
            <Users aria-hidden="true" />
            {size}
          </span>
        ) : null}
        <span className="field__hint">
          {loadError
            ? 'Your audiences did not load. Reload the page to pick one.'
            : picked
              ? KIND_COPY[picked.kind].help
              : value.audienceId === ''
                ? 'Only people on this promotion’s member list.'
                : 'Pick another audience.'}{' '}
          <Link to="/promotions/audiences">Manage audiences</Link>
        </span>
      </div>

      {joining ? (
        <>
          <Segmented<PromotionJoinMode>
            label="How people become members"
            value={value.joinMode}
            onChange={(joinMode) => onChange({ joinMode })}
            options={[
              { value: 'staff', label: 'You add them' },
              { value: 'apply', label: 'They ask' },
              { value: 'auto', label: 'Instantly' },
            ]}
            hint={JOIN_HINT[value.joinMode]}
          />
          {value.joinMode === 'apply' ? (
            <>
              <EvidenceBuilder
                fields={value.evidence}
                onChange={(evidence) => onChange({ evidence })}
                error={errors.evidence ?? null}
              />
              <SelectField
                label="If you say no, can they ask again?"
                value={value.reapplyPolicy}
                onChange={(e) => onChange({ reapplyPolicy: e.target.value as PromotionReapplyPolicy })}
              >
                <option value="free">Yes, any time</option>
                <option value="cooldown_days">Yes, after some days</option>
                <option value="final_until_reopened">No</option>
              </SelectField>
            </>
          ) : null}
          {value.reapplyPolicy === 'cooldown_days' && (value.joinMode === 'apply' || errors.cooldown) ? (
            <TextField
              label="Days to wait"
              type="number"
              min={1}
              max={COOLDOWN_DAYS_MAX}
              step={1}
              value={value.cooldown}
              error={errors.cooldown ?? null}
              onChange={(e) => onChange({ cooldown: e.target.value })}
            />
          ) : null}
        </>
      ) : null}
    </>
  );
}
