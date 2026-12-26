import { useState, type ReactNode } from "react";
import type { FilesChoice } from "../../src/app/deletions";
import { Dialog } from "./dialog";
import { ChoiceList } from "./fields";

/**
 * Deleting a bot, or a workspace with its bots: the owner chooses what becomes of their files, keeping them (archived)
 * preselected. Either way the VMs go, and so do memory, scheduled tasks, queued messages and pending approvals.
 */
export function DeleteWithFilesDialog({ title, body, confirmLabel, plural = false, onClose, onConfirm, more, blocked }: {
  title: string;
  body: ReactNode;
  /** What else the owner decides, below the files' choice (a workspace's credential source accounts). */
  more?: ReactNode;
  /** Why it can't be confirmed yet (said in `more`): its button disabled meanwhile. */
  blocked?: boolean;
  confirmLabel: string;
  /** Said of several bots (a workspace's). */
  plural?: boolean;
  onClose: () => void;
  onConfirm: (files: FilesChoice) => Promise<void>;
}) {
  const [files, setFiles] = useState<FilesChoice>("keep");
  const its = plural ? "their" : "its";
  return <Dialog onClose={onClose} spec={{
    title,
    body,
    children: <><ChoiceList label={plural ? "Their files" : "Its files"} value={files} onChange={(value) => setFiles(value as FilesChoice)} options={[
      { value: "keep", label: "Keep the files", description: `${plural ? "Each home folder is" : "Its home folder is"} moved to Household's archive of homes, with ${its} memory saved there as memory.md. A bot added later under ${plural ? "one of these names" : "this name"} does not get ${plural ? "them" : "it"}.` },
      { value: "delete", label: "Delete the files", description: `${plural ? "Their home folders are" : "Its home folder is"} deleted for good.` },
    ]} />{more}</>,
    confirmLabel,
    ...(blocked ? { confirmDisabled: true } : {}),
    danger: true,
    onConfirm: () => onConfirm(files),
  }} />;
}
