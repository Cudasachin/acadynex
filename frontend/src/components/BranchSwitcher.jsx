/**
 * BranchSwitcher.jsx — Multi-Branch Franchise Switcher for Managing Directors
 *
 * Allows administrators and directors to toggle between branches or view the
 * consolidated franchise view from the dashboard header.
 *
 * The popover is the shared `Menu` primitive rather than a hand-written one,
 * because this switcher had no Escape, no arrow keys, no click-outside and no
 * focus return. And because it used to unmount while the branch list was
 * loading, the header jumped sideways the moment the request landed: it now
 * stays in the DOM from the first frame and reads as disabled until there is a
 * real choice to make.
 */

import { useState, useEffect } from 'react';
import { Globe, Check, ChevronDown } from 'lucide-react';
import api from '../services/api';
import Menu from './ui/Menu';
import { storageGet, storageSet } from '../utils/storageKeys';

const BRANCH_KEY = 'acadynex_selected_branch_id';

export default function BranchSwitcher() {
  const [branches, setBranches] = useState([]);
  const [activeBranchId, setActiveBranchId] = useState(() => {
    return storageGet(BRANCH_KEY) || 'all';
  });
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    async function fetchBranches() {
      try {
        const res = await api.get('/branches');
        if (res.data?.branches) {
          setBranches(res.data.branches);
        }
      } catch (err) {
        console.warn('Could not load branches:', err.message);
      } finally {
        setLoading(false);
      }
    }
    fetchBranches();
  }, []);

  const handleSelect = (branchId) => {
    setActiveBranchId(branchId);
    storageSet(BRANCH_KEY, branchId);
    // Broadcast event for batch & student lists to filter
    window.dispatchEvent(new CustomEvent('branchChanged', { detail: { branchId } }));
  };

  const activeBranch = branches.find((b) => String(b.id) === String(activeBranchId));
  const displayName = loading
    ? 'Loading branches…'
    : activeBranchId === 'all'
      ? 'All Branches (Consolidated)'
      : activeBranch?.name || 'Select Branch';
  // One branch is not a choice and a loading list is not one either — but the
  // header still has to hold the space, so the control stays mounted and
  // answers as disabled instead of appearing out of nowhere.
  const openable = !loading && branches.length > 1;

  const trigger = (
    <button
      type="button"
      disabled={!openable}
      title={openable ? 'Switch active branch franchise view' : undefined}
      className="flex h-9 min-w-[168px] items-center justify-between gap-2 rounded-full border border-hair bg-card px-3 text-xs font-semibold text-ink-2 shadow-e-pill transition-colors hover:border-acc hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc disabled:cursor-not-allowed disabled:text-ink-4 disabled:shadow-none disabled:hover:border-hair disabled:hover:text-ink-4"
    >
      <span className="flex min-w-0 items-center gap-2">
        <span
          className={`h-2 w-2 shrink-0 rounded-full ${openable ? 'bg-acc animate-pulse' : 'bg-ink-4'}`}
          aria-hidden="true"
        />
        <span className="max-w-[140px] truncate">{displayName}</span>
      </span>
      {openable && <ChevronDown className="h-3.5 w-3.5 shrink-0 text-ink-3" aria-hidden="true" />}
    </button>
  );

  if (!openable) {
    return <div className="inline-flex text-left">{trigger}</div>;
  }

  const currentMark = <Check className="h-3.5 w-3.5 shrink-0 text-acc" aria-hidden="true" />;

  const items = [
    { group: 'Franchise Branches' },
    {
      key: 'all',
      icon: Globe,
      label: (
        <>
          Consolidated (All)
          {activeBranchId === 'all' && <span className="sr-only"> (current view)</span>}
        </>
      ),
      trailing: activeBranchId === 'all' ? currentMark : null,
      onSelect: () => handleSelect('all'),
    },
    { separator: true },
    ...branches.map((b) => {
      const isCurrent = String(activeBranchId) === String(b.id);
      return {
        key: String(b.id),
        label: (
          <span className="flex min-w-0 flex-col items-start">
            <span className="min-w-0 truncate">
              {b.name}
              {isCurrent && <span className="sr-only"> (current view)</span>}
            </span>
            <span className="min-w-0 truncate text-micro font-normal text-ink-4">
              {b.code} • {b.city || 'Center'}
            </span>
          </span>
        ),
        trailing: isCurrent ? currentMark : null,
        onSelect: () => handleSelect(String(b.id)),
      };
    }),
  ];

  return (
    <div className="inline-flex text-left">
      <Menu trigger={trigger} items={items} align="start" width={248} />
    </div>
  );
}
