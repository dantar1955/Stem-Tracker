import { Fragment, useCallback, useEffect, useMemo, useState } from 'react'
import { supabase } from '../lib/supabaseClient'
import { BILLING_STATUS_LABELS, downloadBlob, formatCurrency, formatDate, todayStamp } from '../lib/format'
import type { OrderComputed } from '../types/database'

// Orders grouped by month, with order count, labs, teacher stations and
// revenue subtotals per month and a grand total. Months can follow the
// ship date, the bill month or the NetSuite order date.

type GroupBy = 'ship_date' | 'bill_month' | 'order_date'

const GROUP_LABELS: Record<GroupBy, { label: string; none: string }> = {
  ship_date: { label: 'Ship date', none: 'No ship date yet' },
  bill_month: { label: 'Bill month', none: 'No bill month yet' },
  order_date: { label: 'Order date', none: 'No order date' },
}

const CURRENT_YEAR = new Date().getFullYear()
const NO_DATE = 'none'

interface MonthGroup {
  key: string
  label: string
  orders: OrderComputed[]
  labs: number
  ts: number
  revenue: number
}

function monthLabel(key: string): string {
  const [y, m] = key.split('-').map(Number)
  return new Date(y, m - 1, 1).toLocaleDateString('en-US', { month: 'long', year: 'numeric' })
}

export function OrdersByMonthReport() {
  const [year, setYear] = useState(CURRENT_YEAR)
  const [groupBy, setGroupBy] = useState<GroupBy>('ship_date')
  const [showAll, setShowAll] = useState(false)
  const [orders, setOrders] = useState<OrderComputed[]>([])
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    let q = supabase.from('orders_computed').select('*').eq('production_year', year)
    if (!showAll) q = q.eq('in_production', true)
    const { data, error } = await q
    if (error) setError(error.message)
    else {
      // Repeat listings of an order carry no revenue, labs or teacher
      // stations of their own; leave them out so each order counts once.
      const rows = ((data as OrderComputed[]) ?? []).filter(
        (o) => o.revenue != null || o.labs_qty > 0 || o.ts_qty > 0,
      )
      setOrders(rows)
      setError(null)
    }
    setLoading(false)
  }, [year, showAll])

  useEffect(() => {
    load()
  }, [load])

  const groups = useMemo<MonthGroup[]>(() => {
    const map = new Map<string, MonthGroup>()
    for (const o of orders) {
      const date = o[groupBy]
      const key = date ? date.slice(0, 7) : NO_DATE
      const g = map.get(key) ?? {
        key,
        label: key === NO_DATE ? GROUP_LABELS[groupBy].none : monthLabel(key),
        orders: [],
        labs: 0,
        ts: 0,
        revenue: 0,
      }
      g.orders.push(o)
      g.labs += o.labs_qty
      g.ts += o.ts_qty
      g.revenue += Number(o.revenue ?? 0)
      map.set(key, g)
    }
    const list = Array.from(map.values())
    for (const g of list) {
      g.orders.sort((a, b) => (a[groupBy] ?? '').localeCompare(b[groupBy] ?? '') || (a.so_number ?? '').localeCompare(b.so_number ?? ''))
    }
    return list.sort((a, b) => (a.key === NO_DATE ? 1 : b.key === NO_DATE ? -1 : a.key.localeCompare(b.key)))
  }, [orders, groupBy])

  const totals = useMemo(
    () => ({
      orders: orders.length,
      labs: orders.reduce((a, o) => a + o.labs_qty, 0),
      ts: orders.reduce((a, o) => a + o.ts_qty, 0),
      revenue: orders.reduce((a, o) => a + Number(o.revenue ?? 0), 0),
    }),
    [orders],
  )

  function toggle(key: string) {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  async function exportExcel() {
    const ExcelJS = (await import('exceljs')).default
    const wb = new ExcelJS.Workbook()
    const ws = wb.addWorksheet('Orders by month', { views: [{ state: 'frozen', ySplit: 3 }] })
    ws.columns = [
      { key: 'month', width: 22 },
      { key: 'so', width: 14 },
      { key: 'school', width: 34 },
      { key: 'date', width: 14 },
      { key: 'labs', width: 8 },
      { key: 'ts', width: 8 },
      { key: 'total', width: 12 },
      { key: 'revenue', width: 16 },
      { key: 'billing', width: 24 },
    ]
    ws.addRow([`Orders by month — ${year} production year, grouped by ${GROUP_LABELS[groupBy].label.toLowerCase()}${showAll ? ' (all orders)' : ''}`]).font = { bold: true, size: 13 }
    ws.addRow([])
    const header = ws.addRow(['Month', 'S/O #', 'School', GROUP_LABELS[groupBy].label, 'Labs', 'TS', 'Labs + TS', 'Revenue', 'Billing status'])
    header.font = { bold: true, color: { argb: 'FFFFFFFF' } }
    header.eachCell((c) => (c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A8A' } }))
    for (const g of groups) {
      for (const o of g.orders) {
        ws.addRow({
          month: g.label,
          so: o.so_number ?? '',
          school: o.school,
          date: o[groupBy] ? new Date(`${o[groupBy]}T00:00:00`) : null,
          labs: o.labs_qty,
          ts: o.ts_qty,
          total: o.labs_qty + o.ts_qty,
          revenue: o.revenue != null ? Number(o.revenue) : null,
          billing: BILLING_STATUS_LABELS[o.billing_status],
        })
      }
      const sub = ws.addRow({
        month: `${g.label} subtotal`,
        school: `${g.orders.length} ${g.orders.length === 1 ? "order" : "orders"}`,
        labs: g.labs,
        ts: g.ts,
        total: g.labs + g.ts,
        revenue: g.revenue,
      })
      sub.font = { bold: true }
      sub.eachCell((c) => (c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } }))
    }
    const grand = ws.addRow({
      month: 'Grand total',
      school: `${totals.orders} orders`,
      labs: totals.labs,
      ts: totals.ts,
      total: totals.labs + totals.ts,
      revenue: totals.revenue,
    })
    grand.font = { bold: true, color: { argb: 'FFFFFFFF' } }
    grand.eachCell((c) => (c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A8A' } }))
    ws.getColumn('date').numFmt = 'm/d/yyyy'
    ws.getColumn('revenue').numFmt = '$#,##0.00'
    const buf = await wb.xlsx.writeBuffer()
    downloadBlob(new Blob([buf]), `orders-by-month-${year}-${groupBy}-${todayStamp()}.xlsx`)
  }

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-end gap-3">
        <h3 className="mr-auto text-sm font-semibold uppercase tracking-wide text-slate-500">
          Orders by month — labs &amp; teacher stations
        </h3>
        <label className="text-sm print:hidden">
          <span className="block text-xs text-slate-500">Production year</span>
          <select value={year} onChange={(e) => setYear(Number(e.target.value))} className="rounded-md border border-slate-300 px-2 py-1">
            {[CURRENT_YEAR + 1, CURRENT_YEAR, CURRENT_YEAR - 1, CURRENT_YEAR - 2].map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </select>
        </label>
        <label className="text-sm print:hidden">
          <span className="block text-xs text-slate-500">Group months by</span>
          <select value={groupBy} onChange={(e) => setGroupBy(e.target.value as GroupBy)} className="rounded-md border border-slate-300 px-2 py-1">
            {(Object.keys(GROUP_LABELS) as GroupBy[]).map((g) => (
              <option key={g} value={g}>
                {GROUP_LABELS[g].label}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-2 pb-1 text-sm text-slate-700 print:hidden">
          <input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} />
          Include non-lab orders
        </label>
        <div className="flex gap-2 print:hidden">
          <button
            onClick={() => setCollapsed(collapsed.size ? new Set() : new Set(groups.map((g) => g.key)))}
            className="rounded-md border border-slate-300 px-3 py-1.5 text-sm hover:bg-slate-100"
          >
            {collapsed.size ? 'Expand all' : 'Subtotals only'}
          </button>
          <button onClick={exportExcel} className="rounded-md border border-slate-300 px-3 py-1.5 text-sm hover:bg-slate-100">
            Export to Excel
          </button>
          <button onClick={() => window.print()} className="rounded-md border border-slate-300 px-3 py-1.5 text-sm hover:bg-slate-100">
            Print
          </button>
        </div>
      </div>

      {error && <p className="text-sm text-red-600">{error}</p>}

      <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
        <table className="min-w-full text-sm">
          <thead className="bg-slate-50 text-xs uppercase text-slate-500">
            <tr>
              <th className="px-3 py-2 text-left">Month / S/O #</th>
              <th className="px-3 py-2 text-left">School</th>
              <th className="px-3 py-2 text-left">{GROUP_LABELS[groupBy].label}</th>
              <th className="px-3 py-2 text-right">Labs</th>
              <th className="px-3 py-2 text-right">TS</th>
              <th className="px-3 py-2 text-right">Labs + TS</th>
              <th className="px-3 py-2 text-right">Revenue</th>
              <th className="px-3 py-2 text-left">Billing status</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr>
                <td colSpan={8} className="px-3 py-6 text-center text-slate-400">
                  Loading…
                </td>
              </tr>
            ) : groups.length === 0 ? (
              <tr>
                <td colSpan={8} className="px-3 py-6 text-center text-slate-400">
                  No orders for {year}.
                </td>
              </tr>
            ) : (
              groups.map((g) => (
                <Fragment key={g.key}>
                  <tr
                    onClick={() => toggle(g.key)}
                    className="cursor-pointer border-t border-slate-300 bg-slate-100 font-semibold text-slate-900 hover:bg-slate-200"
                  >
                    <td className="px-3 py-2" colSpan={3}>
                      <span className="mr-2 inline-block w-3 text-slate-500 print:hidden">{collapsed.has(g.key) ? '▸' : '▾'}</span>
                      {g.label}
                      <span className="ml-2 font-normal text-slate-500">
                        · {g.orders.length} {g.orders.length === 1 ? 'order' : 'orders'}
                      </span>
                    </td>
                    <td className="px-3 py-2 text-right">{g.labs}</td>
                    <td className="px-3 py-2 text-right">{g.ts}</td>
                    <td className="px-3 py-2 text-right">{g.labs + g.ts}</td>
                    <td className="px-3 py-2 text-right">{formatCurrency(g.revenue)}</td>
                    <td className="px-3 py-2" />
                  </tr>
                  {!collapsed.has(g.key) &&
                    g.orders.map((o) => (
                      <tr key={o.id} className="border-t border-slate-100">
                        <td className="whitespace-nowrap py-1.5 pl-9 pr-3 text-slate-700">{o.so_number ?? '—'}</td>
                        <td className="px-3 py-1.5">
                          {o.school}
                          {o.at_risk && (
                            <span className="ml-2 rounded bg-red-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-red-700">At risk</span>
                          )}
                        </td>
                        <td className="px-3 py-1.5">{formatDate(o[groupBy])}</td>
                        <td className="px-3 py-1.5 text-right">{o.labs_qty || '—'}</td>
                        <td className="px-3 py-1.5 text-right">{o.ts_qty || '—'}</td>
                        <td className="px-3 py-1.5 text-right">{o.labs_qty + o.ts_qty || '—'}</td>
                        <td className="px-3 py-1.5 text-right">{formatCurrency(o.revenue)}</td>
                        <td className="px-3 py-1.5 text-slate-600">{BILLING_STATUS_LABELS[o.billing_status]}</td>
                      </tr>
                    ))}
                </Fragment>
              ))
            )}
          </tbody>
          {!loading && groups.length > 0 && (
            <tfoot>
              <tr className="bg-blue-950 font-bold text-white">
                <td className="px-3 py-2" colSpan={3}>
                  Grand total · {totals.orders} orders
                </td>
                <td className="px-3 py-2 text-right">{totals.labs}</td>
                <td className="px-3 py-2 text-right">{totals.ts}</td>
                <td className="px-3 py-2 text-right">{totals.labs + totals.ts}</td>
                <td className="px-3 py-2 text-right">{formatCurrency(totals.revenue)}</td>
                <td className="px-3 py-2" />
              </tr>
            </tfoot>
          )}
        </table>
      </div>
      <p className="text-xs text-slate-500">
        Each order counts once (repeat listings of the same order are left out). Labs and teacher stations come from the NetSuite
        line items. Click a month to show or hide its orders.
      </p>
    </section>
  )
}
