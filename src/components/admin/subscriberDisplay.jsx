import { plans } from './subscriberActions';

export const statuses = {
  active: ['Active', 'success'],
  trialing: ['Trialing', 'info'],
  expired: ['Expired', 'warning'],
  cancelled: ['Cancelled', 'neutral'],
  missing: ['Missing', 'neutral'],
  blocked: ['Blocked', 'danger'],
};

const php = new Intl.NumberFormat('en-PH', { style: 'currency', currency: 'PHP', minimumFractionDigits: 0 });
const date = new Intl.DateTimeFormat('en-PH', { timeZone: 'Asia/Manila', dateStyle: 'medium' });
const clock = new Intl.DateTimeFormat('en-PH', { timeZone: 'Asia/Manila', timeStyle: 'short' });

export function pesos(amount) {
  return amount > 0 && amount < 0.01 ? '< ₱0.01' : php.format(amount);
}

export function planName(plan) {
  return plans.includes(plan) ? plan[0].toUpperCase() + plan.slice(1) : 'No plan';
}

export function Timestamp({ at }) {
  if (at == null) return <span className="sd-secondary">Not set</span>;
  return <time dateTime={new Date(at).toISOString()}>{date.format(at)}{' '}<span>{clock.format(at)} PHT</span></time>;
}

export function Identity({ name, id }) {
  return <><strong className="sd-name"><bdi>{name || 'Unnamed'}</bdi></strong><bdi className="sd-id">{id}</bdi></>;
}

export function Subscription({ row }) {
  const [label, tone] = statuses[row.status];
  return <div className="sd-plan"><span>{planName(row.plan)}</span><span className={`pill pill--${tone}`}>{label}</span></div>;
}
