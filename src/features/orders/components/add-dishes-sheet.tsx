'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Search, XIcon } from 'lucide-react';
import { useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { toast } from 'sonner';

import { FoodTypeMark } from '@/components/shared/food-type-mark';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { useLive } from '@/features/live/live-provider';
import { BOARD_MUTATION_KEY, menuKey } from '@/features/live/query-client';
import { isUnrecognizedAction } from '@/features/new-version/stale';
import {
  addToCart,
  cartCount,
  cartLineFor,
  cartTotalPaise,
  EMPTY_CART,
  lineKey,
  lineLabel,
  randomUuid,
  refusedKeys,
  removeLines,
  setLineNote,
  setLineQuantity,
  setOrderNote,
  toOrderLines,
  type Cart,
  type NewCartLine,
} from '@/features/ordering/cart';
import { OptionsSheet } from '@/features/ordering/components/options-sheet';
import { QuantityStepper } from '@/features/ordering/components/quantity-stepper';
import { MAX_LINE_NOTE, MAX_ORDER_NOTE } from '@/features/ordering/limits';
import { filterMenu } from '@/features/ordering/menu-filter';
import type { PlaceOrderInput } from '@/features/ordering/schemas';
import type { CustomerMenuItem } from '@/features/ordering/types';
import { formatINR } from '@/lib/money';
import { createClient } from '@/lib/supabase/browser';

import {
  placeStaffOrder,
  placeTakeawayOrder,
  type PlacedTakeaway,
  type PlaceResult,
  type StaffOrder,
} from '../actions';
import { rememberOwnOrder } from '../alert-store';
import type { Board, BoardTable, TakeawayOrder } from '../board';
import { useStaffLang, useStaffStrings } from '../staff-lang';
import { fetchStaffMenu } from '../staff-menu';
import type { BoardMode } from './live-board';
import { TakeawayPlaced } from './takeaway-placed';

/** What the dishes are for: a table, an open takeaway order, or a new one (null). */
export type OrderTarget =
  { kind: 'table'; table: BoardTable } | { kind: 'takeaway'; order: TakeawayOrder | null };

type AddDishesSheetProps = {
  board: Board;
  mode: BoardMode;
  /** Open while set. */
  target: OrderTarget | null;
  onClose: () => void;
  /** What takes the focus as it closes, if not what had it before. */
  finalFocus?: RefObject<HTMLElement | null>;
};

/**
 * "Add dishes", "Add order" and "New takeaway" (spec §13.2, §10.8;
 * docs/DECISIONS.md P11-22): a compact menu picker that places a new round —
 * it never edits earlier ones.
 */
export function AddDishesSheet({ board, mode, target, onClose, finalFocus }: AddDishesSheetProps) {
  const t = useStaffStrings();
  return (
    <Sheet open={target !== null} onOpenChange={(open) => !open && onClose()}>
      <SheetContent
        side="right"
        showCloseButton={false}
        finalFocus={finalFocus}
        className="w-full gap-0 sm:max-w-xl"
      >
        {target?.kind === 'table' && (
          <TableOrder key={target.table.id} board={board} table={target.table} onDone={onClose} />
        )}
        {target?.kind === 'takeaway' &&
          (target.order ? (
            <TakeawayRound board={board} order={target.order} onDone={onClose} />
          ) : (
            <NewTakeaway board={board} mode={mode} onDone={onClose} />
          ))}
        <SheetClose
          render={<Button variant="ghost" size="icon-touch" className="absolute top-2 right-2" />}
        >
          <XIcon aria-hidden />
          <span className="sr-only">{t.close}</span>
        </SheetClose>
      </SheetContent>
    </Sheet>
  );
}

/** Another round for a table; a free one gets "Add order", which opens a session. */
function TableOrder({
  board,
  table,
  onDone,
}: {
  board: Board;
  table: BoardTable;
  onDone: () => void;
}) {
  const t = useStaffStrings();
  const [sessionAtOpen] = useState(table.session?.id ?? null);
  const heading = t.table(table.label);
  const hasSession = table.session !== null;
  const sessionChanged = (table.session?.id ?? null) !== sessionAtOpen;

  function onPlaced({ roundNumber, assignedWaiterId }: StaffOrder) {
    const nowMine =
      assignedWaiterId !== null &&
      assignedWaiterId === board.myWaiterId &&
      !table.session?.assignedWaiterId;
    toast.success(
      roundNumber === 1 ? t.add.placedFirst(heading) : t.add.placedRound(roundNumber, heading),
      { description: nowMine ? t.add.nowYours : undefined },
    );
    onDone();
  }

  return (
    <Picker<StaffOrder>
      title={`${hasSession ? t.drawer.addDishes : t.drawer.addOrder} · ${heading}`}
      hint={hasSession ? t.add.toSession : t.add.toNewSession}
      notice={sessionChanged ? t.add.changed(heading, sessionAtOpen !== null) : undefined}
      canOrder={board.canOrder}
      place={(input) => placeStaffOrder({ ...input, tableId: table.id })}
      onPlaced={onPlaced}
    />
  );
}

/** Another round for a takeaway order that isn't billed yet. */
function TakeawayRound({
  board,
  order,
  onDone,
}: {
  board: Board;
  order: TakeawayOrder;
  onDone: () => void;
}) {
  const t = useStaffStrings();
  const heading = t.takeaway.heading(order.tokenNumber);
  return (
    <Picker<PlacedTakeaway>
      title={`${t.drawer.addDishes} · ${heading}`}
      hint={t.add.toSession}
      canOrder={board.canOrder}
      place={(input) => placeTakeawayOrder({ ...input, sessionId: order.id })}
      onPlaced={({ roundNumber }) => {
        toast.success(t.add.placedRound(roundNumber, heading));
        onDone();
      }}
    />
  );
}

/** A new takeaway order: the picker, then its token, then perhaps the next order. */
function NewTakeaway({
  board,
  mode,
  onDone,
}: {
  board: Board;
  mode: BoardMode;
  onDone: () => void;
}) {
  const t = useStaffStrings();
  const [placed, setPlaced] = useState<PlacedTakeaway | null>(null);
  // From the second order on, the picker takes the focus from the New order button.
  const [again, setAgain] = useState(false);

  if (placed) {
    return (
      <TakeawayPlaced
        placed={placed}
        mode={mode}
        onAnother={() => {
          setPlaced(null);
          setAgain(true);
        }}
        onDone={onDone}
      />
    );
  }
  return (
    <Picker<PlacedTakeaway>
      title={t.takeaway.newTitle}
      hint={t.takeaway.newHint}
      canOrder={board.canOrder}
      place={(input) => placeTakeawayOrder({ ...input, sessionId: null })}
      onPlaced={setPlaced}
      focusTitle={again}
    />
  );
}

const price = (paise: number) => formatINR(paise, { fraction: 'auto' });

type PickerProps<T extends { orderId: string }> = {
  title: string;
  hint: string;
  /** What changed since the picker opened, e.g. the table was billed. */
  notice?: string;
  canOrder: boolean;
  place: (input: PlaceOrderInput) => Promise<PlaceResult<T>>;
  onPlaced: (placed: T) => void;
  /** Takes the focus as it appears, when it replaces something else in the sheet. */
  focusTitle?: boolean;
};

function Picker<T extends { orderId: string }>({
  title,
  hint,
  notice,
  canOrder,
  place: placeOrder,
  onPlaced,
  focusTitle = false,
}: PickerProps<T>) {
  const ids = useId();
  const queryClient = useQueryClient();
  const { restaurantId } = useLive();
  const t = useStaffStrings();
  const lang = useStaffLang();
  const [cart, setCart] = useState<Cart>(EMPTY_CART);
  const [search, setSearch] = useState('');
  // Made when the picker opens, kept across retries, so a retry never doubles the round.
  const [idempotencyKey, setIdempotencyKey] = useState(randomUuid);
  const [error, setError] = useState<string | null>(null);
  // The last try got no answer, so the order may be in. The key would bring back that order, not a
  // changed one, so the same dishes go again before any more are picked.
  const [unanswered, setUnanswered] = useState(false);
  const [sheetItem, setSheetItem] = useState<CustomerMenuItem | null>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    if (focusTitle) titleRef.current?.focus();
  }, [focusTitle]);

  const menu = useQuery({
    // By language too: the names differ, and /admin/live shares the cache.
    queryKey: [...menuKey(restaurantId), lang],
    queryFn: () => fetchStaffMenu(createClient(), lang),
    staleTime: 60_000,
  });

  const place = useMutation({
    mutationKey: BOARD_MUTATION_KEY,
    mutationFn: (input: PlaceOrderInput) => placeOrder(input),
    // A refetch already on its way could bring the new round back before this
    // device knows it placed it, and chime for its own order.
    onMutate: () => queryClient.cancelQueries({ queryKey: ['board'] }),
    onSuccess: (result) => {
      // Before the board refetches, so this device doesn't chime for its own order.
      if (result.ok) rememberOwnOrder(result.data.orderId);
    },
    onSettled: () => {
      if (queryClient.isMutating({ mutationKey: BOARD_MUTATION_KEY }) === 1) {
        void queryClient.invalidateQueries({ queryKey: ['board'] });
      }
    },
  });

  const count = cartCount(cart);
  const shown = filterMenu(menu.data ?? [], search, false);

  function add(line: NewCartLine, quantity = 1, note = '') {
    setSheetItem(null);
    const next = addToCart(cart, line, quantity, note);
    if (!next) {
      setError(t.add.tooMany);
      return;
    }
    setError(null);
    setCart(next);
  }

  async function submit() {
    setError(null);
    let result: PlaceResult<T>;
    try {
      result = await place.mutateAsync({
        idempotencyKey,
        lines: toOrderLines(cart),
        note: cart.note.trim() || null,
      });
    } catch (error) {
      // An older build: the refresh notice explains (docs/DECISIONS.md VPS-8).
      if (isUnrecognizedAction(error)) return;
      setUnanswered(true);
      setError(t.add.unanswered);
      return;
    }
    setUnanswered(false);
    if (!result.ok) {
      if (result.unavailableLines?.length) {
        const { cart: next, removed } = removeLines(
          cart,
          refusedKeys(cart.lines, result.unavailableLines),
        );
        setCart(next);
        setError(t.add.unavailable(removed));
        void queryClient.invalidateQueries({ queryKey: menuKey(restaurantId) });
      } else {
        setError(t.refusal(result));
      }
      return;
    }

    setCart(EMPTY_CART);
    setIdempotencyKey(randomUuid());
    onPlaced(result.data);
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <SheetHeader className="gap-2 border-b border-line pr-14">
        <SheetTitle
          ref={titleRef}
          tabIndex={-1}
          className="text-xl font-bold text-ink focus-visible:outline-none"
        >
          {title}
        </SheetTitle>
        <SheetDescription className="text-sm text-ink-muted">{hint}</SheetDescription>
        {notice && (
          <p
            role="status"
            className="rounded-md border border-attention px-3 py-2 text-sm text-ink"
          >
            {notice}
          </p>
        )}
        <div className="relative">
          <Search
            aria-hidden
            className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-ink-muted"
          />
          <Input
            type="search"
            aria-label={t.add.search}
            placeholder={t.add.search}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            className="h-11 pl-9 text-base"
          />
        </div>
      </SheetHeader>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {menu.isPending ? (
          <div role="status" className="flex flex-col gap-2">
            <span className="sr-only">{t.add.loadingMenu}</span>
            {[0, 1, 2, 3].map((i) => (
              <Skeleton key={i} className="h-14 rounded-lg" />
            ))}
          </div>
        ) : menu.isError ? (
          <div role="alert" className="flex flex-col items-start gap-2 text-sm text-ink">
            {t.add.menuFailed}
            <Button variant="outline" size="touch" onClick={() => void menu.refetch()}>
              {t.tryAgain}
            </Button>
          </div>
        ) : shown.length === 0 ? (
          <p className="py-6 text-center text-sm text-ink-muted">
            {search ? t.add.noMatch(search.trim()) : t.add.emptyMenu}
          </p>
        ) : (
          <fieldset disabled={unanswered} role="presentation" className="min-w-0">
            {shown.map((category) => (
              <section key={category.id} aria-labelledby={`${ids}-${category.id}`} className="mb-4">
                <h3
                  id={`${ids}-${category.id}`}
                  className="mb-1 text-sm font-semibold tracking-wide text-ink-muted"
                >
                  {category.name}
                </h3>
                <ul className="flex flex-col">
                  {category.items.map((item) => (
                    <MenuRow
                      key={item.id}
                      item={item}
                      cart={cart}
                      onAdd={add}
                      onChoose={() => setSheetItem(item)}
                      onSetCart={setCart}
                    />
                  ))}
                </ul>
              </section>
            ))}
          </fieldset>
        )}
      </div>

      <div className="flex max-h-[45dvh] flex-col gap-3 overflow-y-auto border-t border-line bg-surface p-4">
        {cart.lines.length > 0 && (
          <fieldset
            disabled={unanswered}
            role="presentation"
            className="flex min-w-0 flex-col gap-3"
          >
            <ul aria-label={t.add.thisRound} className="flex flex-col gap-2">
              {cart.lines.map((line) => {
                const key = lineKey(line);
                const name = lineLabel(line);
                return (
                  <li key={key} className="flex flex-col gap-1.5 rounded-lg border border-line p-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex min-w-0 items-center gap-2 text-base text-ink">
                        <FoodTypeMark
                          type={line.foodType}
                          size="sm"
                          label={t.foodType[line.foodType]}
                        />
                        <span className="min-w-0 break-words">{name}</span>
                      </span>
                      <QuantityStepper
                        value={line.quantity}
                        onChange={(quantity) => setCart(setLineQuantity(cart, key, quantity))}
                        itemName={name}
                      />
                    </div>
                    <Input
                      aria-label={t.add.noteFor(name)}
                      placeholder={t.add.notePlaceholder}
                      value={line.note}
                      maxLength={MAX_LINE_NOTE}
                      onChange={(event) => setCart(setLineNote(cart, key, event.target.value))}
                      className="h-11 text-sm"
                    />
                  </li>
                );
              })}
            </ul>
            <Textarea
              aria-label={t.add.roundNote}
              placeholder={t.add.roundNotePlaceholder}
              value={cart.note}
              maxLength={MAX_ORDER_NOTE}
              onChange={(event) => setCart(setOrderNote(cart, event.target.value))}
              rows={1}
              className="text-sm"
            />
          </fieldset>
        )}

        {error && (
          <p role="alert" className="text-sm font-medium text-status-void">
            {error}
          </p>
        )}
        {!canOrder && <p className="text-sm text-ink-muted">{t.drawer.paused}</p>}

        <div className="flex items-center justify-between gap-3">
          <span aria-live="polite" className="text-base font-semibold text-ink tabular-nums">
            {count === 0
              ? t.add.noDishes
              : `${t.add.items(count)} · ${price(cartTotalPaise(cart))}`}
          </span>
          <Button
            size="touch"
            onClick={() => void submit()}
            disabled={count === 0 || place.isPending || !canOrder}
          >
            {place.isPending ? t.add.placing : t.add.place}
          </Button>
        </div>
      </div>
      <OptionsSheet
        item={sheetItem}
        onClose={() => setSheetItem(null)}
        onAdd={add}
        addLabel={t.add.addToRound}
      />
    </div>
  );
}

type MenuRowProps = {
  item: CustomerMenuItem;
  cart: Cart;
  onAdd: (line: NewCartLine) => void;
  /** Dishes with add-ons are chosen in the options sheet. */
  onChoose: () => void;
  onSetCart: (cart: Cart) => void;
};

function MenuRow({ item, cart, onAdd, onChoose, onSetCart }: MenuRowProps) {
  const t = useStaffStrings();
  const simpleKey = lineKey({ menuItemId: item.id, variantId: null });
  const simpleLine = cart.lines.find((line) => lineKey(line) === simpleKey);

  return (
    <li className="flex flex-wrap items-center justify-between gap-2 border-b border-line py-2 last:border-b-0">
      <span className="flex min-w-0 items-center gap-2">
        <FoodTypeMark type={item.foodType} size="sm" label={t.foodType[item.foodType]} />
        <span className={item.isAvailable ? 'text-base text-ink' : 'text-base text-ink-muted'}>
          {item.name}
        </span>
        {item.variants.length === 0 && (
          <span className="text-sm text-ink-muted tabular-nums">{price(item.pricePaise)}</span>
        )}
      </span>

      {!item.isAvailable ? (
        <span className="text-sm font-medium text-ink-muted">{t.add.outOfStock}</span>
      ) : item.addonGroups.length > 0 ? (
        <Button variant="outline" size="touch" aria-haspopup="dialog" onClick={onChoose}>
          {t.add.choose}
          <span className="sr-only"> {item.name}</span>
        </Button>
      ) : item.variants.length > 0 ? (
        <span className="flex flex-wrap gap-2">
          {item.variants.map((variant) => (
            <Button
              key={variant.id}
              variant="outline"
              size="touch"
              onClick={() => onAdd(cartLineFor(item, variant.id))}
            >
              {/* The name starts with the visible text (WCAG 2.5.3). */}
              {variant.name} · <span className="tabular-nums">{price(variant.pricePaise)}</span>
              <span className="sr-only">{t.add.addName(item.name)}</span>
            </Button>
          ))}
        </span>
      ) : simpleLine ? (
        <QuantityStepper
          value={simpleLine.quantity}
          onChange={(quantity) => onSetCart(setLineQuantity(cart, simpleKey, quantity))}
          itemName={item.name}
        />
      ) : (
        <Button variant="outline" size="touch" onClick={() => onAdd(cartLineFor(item, null))}>
          {t.add.add}
          <span className="sr-only"> {item.name}</span>
        </Button>
      )}
    </li>
  );
}
