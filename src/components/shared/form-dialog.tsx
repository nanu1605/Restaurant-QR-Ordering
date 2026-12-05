'use client';

import type { ReactNode } from 'react';

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

/**
 * A dialog that holds one form: its title and what it does, then the form, mounted only while the
 * dialog is open, so each opening starts afresh (a new request id, today's date). It scrolls
 * inside itself on a short screen.
 */
export function FormDialog({
  open,
  onClose,
  title,
  description,
  finalFocus,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description: string;
  /**
   * Where the focus goes as it closes, when not back to what opened it (which what it did may have
   * taken off the page): an element, or true for that default.
   */
  finalFocus?: () => HTMLElement | true;
  children: ReactNode;
}) {
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-md" finalFocus={finalFocus}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {open && children}
      </DialogContent>
    </Dialog>
  );
}
