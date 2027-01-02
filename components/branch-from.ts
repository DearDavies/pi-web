import { createContext } from "react";

export interface BranchFrom {
  /** The entry the next message goes after, or the prompt it replaces. */
  pendingEntryId: string | null;
  /** Absent while the session is busy. */
  onBranch?: (entryId: string) => void;
  onCancel?: () => void;
}

/**
 * "Branch from here" under a reply (#2664). A context read by the button alone: a run's start and
 * end and a pending edit change it, and as props they would render every reply again.
 */
export const BranchFromContext = createContext<BranchFrom | null>(null);
