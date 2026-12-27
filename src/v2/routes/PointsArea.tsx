import { useState } from 'react';
import { Outlet, useLocation } from 'react-router-dom';
import { Recycle } from 'lucide-react';
import { marketingApi } from '../../data/api-marketing';
import { useAsync } from '../lib/useAsync';
import { peekAtPoints, refreshPoints, usePoints } from '../lib/pointsState';
import { Modal } from '../ui/Modal';
import { PageHeader } from '../ui/Page';
import { Button, EmptyState, Loading } from '../ui/primitives';
import { useToast } from '../ui/Toast';

/** The spool and points pages, or one quiet page while spool points are paused. */
export default function PointsArea() {
  const { state, shown } = usePoints();
  const guided = new URLSearchParams(useLocation().search).has('guide');
  if (shown || guided) return <Outlet />;
  if (state === 'unknown') return <Loading what="spool points" />;
  return <Paused />;
}

function Paused() {
  const toast = useToast();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const queue = useAsync((signal) => marketingApi.listReturns('needs_action', { limit: 1 }, signal), []);
  const c = queue.data?.counts;
  const open = c ? c.requested + c.scheduled + c.collected + c.received : 0;

  async function resume() {
    setBusy(true);
    try {
      const [programs, settings] = await Promise.all([marketingApi.listPrograms(), marketingApi.getSettings()]);
      const program = programs.find((p) => p.id === settings.defaultReturnProgramId);
      if (!program) {
        peekAtPoints();
        toast.show('Choose which programme customers join, under Points and costs');
        return;
      }
      if (program.status !== 'active') {
        await marketingApi.patchProgram(program.id, { expectedRevision: program.revision, status: 'active' });
      }
      await refreshPoints();
      toast.show('Spool points are back on');
    } catch (cause) {
      setAsking(false);
      toast.show(cause instanceof Error && cause.message ? cause.message : 'Something went wrong.', 'critical');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="page">
      <PageHeader icon={<Recycle />} title="Spool points" />
      <div className="card">
        <EmptyState
          icon={<Recycle />}
          title="Spool points are paused"
          body={
            open > 0
              ? `Customers can’t send spools back right now. You still have ${open} open ${open === 1 ? 'pickup' : 'pickups'} to finish.`
              : 'Customers can’t send spools back right now, so these pages are tucked away.'
          }
          actions={
            <>
              {open > 0 ? (
                <Button tone="primary" onClick={peekAtPoints}>
                  Finish open pickups
                </Button>
              ) : null}
              <Button tone={open > 0 ? 'default' : 'primary'} onClick={() => setAsking(true)}>
                Turn back on
              </Button>
              {open > 0 ? null : <Button onClick={peekAtPoints}>Open anyway</Button>}
            </>
          }
        />
      </div>
      {asking ? (
        <Modal
          title="Turn spool points back on?"
          onClose={() => setAsking(false)}
          footer={
            <>
              <Button onClick={() => setAsking(false)}>Cancel</Button>
              <Button tone="primary" busy={busy} onClick={() => void resume()}>
                Turn on
              </Button>
            </>
          }
        >
          <p style={{ margin: 0 }}>Customers see it in the shop straight away and can ask for a pickup.</p>
        </Modal>
      ) : null}
    </div>
  );
}
