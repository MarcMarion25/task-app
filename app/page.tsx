'use client'

import { useEffect, useState, type CSSProperties, type ReactNode } from 'react'
import { supabase } from '@/app/lib/supabase'

/* =========================================================================
   TYPES
   ========================================================================= */

type Task = {
  id: string
  title: string
  due_date: string | null
  status: string | null
  completed: boolean
  comp_date: string | null
  priority?: string | null
}

/* =========================================================================
   DATE HELPERS
   All app dates are local calendar dates in 'YYYY-MM-DD' form.
   parseLocalDate avoids new Date('YYYY-MM-DD'), which reads as UTC midnight
   and lands on the previous day in US time zones.
   ========================================================================= */

const DAY_MS = 1000 * 60 * 60 * 24
const DEFAULT_START = '2026-01-01'
const WEEKDAYS_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const WEEKDAYS_LONG = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
]

const pad = (n: number) => String(n).padStart(2, '0')

const toDateStr = (d: Date) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`

const getTodayStr = () => toDateStr(new Date())

const getTomorrowStr = () => {
  const d = new Date()
  d.setDate(d.getDate() + 1)
  return toDateStr(d)
}

/** 'YYYY-MM-DD' (or an ISO timestamp) -> local midnight of that date */
const parseLocalDate = (s: string) => {
  const [y, m, d] = s.slice(0, 10).split('-').map(Number)
  return new Date(y, m - 1, d)
}

/** Whole days from a to b (both local midnights; rounding absorbs DST) */
const daysBetween = (a: Date, b: Date) =>
  Math.round((b.getTime() - a.getTime()) / DAY_MS)

const msUntilMidnight = () => {
  const now = new Date()
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)
  return midnight.getTime() - now.getTime()
}

/** Local day counter: changes at local midnight, used to rotate daily text */
const localDayNumber = () =>
  Math.floor((Date.now() - new Date().getTimezoneOffset() * 60000) / DAY_MS)

const formatLongDay = (s: string) =>
  parseLocalDate(s).toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  })

/* =========================================================================
   RECURRENCE
   ========================================================================= */

/** Is a habit due on a given local date? */
const isHabitDueOn = (habit: any, date: Date) => {
  if (habit.frequency_type === 'daily') return true
  if (habit.frequency_type === 'weekly') return habit.weekday === date.getDay()
  if (habit.frequency_type === 'interval') {
    if (!habit.start_date || !habit.interval_days) return false
    const diff = daysBetween(parseLocalDate(habit.start_date), date)
    return diff >= 0 && diff % habit.interval_days === 0
  }
  return false
}

/** Is a recurring task template due on a given local date? */
const isTaskTemplateDueOn = (task: any, date: Date) => {
  const anchorStr: string | null = task.due_date || task.created_at || null
  const anchor = anchorStr ? parseLocalDate(anchorStr) : null

  switch (task.frequency_type) {
    case 'daily':
      return true
    case 'weekly':
      if (task.weekday !== null && task.weekday !== undefined) {
        return task.weekday === date.getDay()
      }
      return !!anchor && anchor.getDay() === date.getDay()
    case 'monthly':
      return !!anchor && anchor.getDate() === date.getDate()
    case 'interval': {
      if (!anchor || !task.interval_days) return false
      const diff = daysBetween(anchor, date)
      return diff >= 0 && diff % task.interval_days === 0
    }
    default:
      return false
  }
}

/** Supabase returns at most 1000 rows per request; page through all of them */
const fetchAllRows = async (table: string, columns: string) => {
  const rows: any[] = []
  const size = 1000
  for (let from = 0; ; from += size) {
    const { data, error } = await supabase
      .from(table)
      .select(columns)
      .order('id')
      .range(from, from + size - 1)
    if (error || !data) break
    rows.push(...data)
    if (data.length < size) break
  }
  return rows
}

/** Create any missing habit_logs rows from each habit's start date to today */
const generateHabitLogs = async () => {
  const { data: habits } = await supabase.from('habits').select('*')
  if (!habits?.length) return

  const logs = await fetchAllRows('habit_logs', 'id, habit_id, log_date')
  const existing = new Set(logs.map((l) => `${l.habit_id}|${l.log_date}`))

  const today = parseLocalDate(getTodayStr())
  const toInsert: any[] = []

  for (const habit of habits) {
    if (!habit.start_date) continue

    for (
      const d = parseLocalDate(habit.start_date);
      d <= today;
      d.setDate(d.getDate() + 1)
    ) {
      const dateStr = toDateStr(d)
      if (!isHabitDueOn(habit, d)) continue
      if (existing.has(`${habit.id}|${dateStr}`)) continue
      toInsert.push({ habit_id: habit.id, log_date: dateStr, completed: false })
    }
  }

  if (toInsert.length) await supabase.from('habit_logs').insert(toInsert)
}

/** Create today's instance of each recurring task template that is due */
const generateRecurringTasks = async () => {
  const todayStr = getTodayStr()
  const today = parseLocalDate(todayStr)

  const { data: templates } = await supabase
    .from('tasks')
    .select('*')
    .is('parent_id', null)
    .neq('frequency_type', 'once')

  if (!templates?.length) return

  const { data: todays } = await supabase
    .from('tasks')
    .select('parent_id')
    .eq('due_date', todayStr)
    .not('parent_id', 'is', null)

  const alreadyCreated = new Set((todays || []).map((t: any) => t.parent_id))

  const toInsert = templates
    .filter((t: any) => t.frequency_type && !alreadyCreated.has(t.id))
    .filter((t: any) => isTaskTemplateDueOn(t, today))
    .map((t: any) => ({
      title: t.title,
      due_date: todayStr,
      status: t.status,
      completed: false,
      parent_id: t.id, // link to template
      frequency_type: 'once', // instance is not recurring
    }))

  if (toInsert.length) await supabase.from('tasks').insert(toInsert)
}

/** Upsert today's habit score into daily_logs (user_id + date unique) */
const upsertDailyScore = async (
  date: string,
  completed: number,
  total: number
) => {
  const score = total > 0 ? Math.round((completed / total) * 100) : 0

  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return // not signed in — skip write

  await supabase
    .from('daily_logs')
    .upsert(
      {
        user_id: user.id,
        date,
        habits_completed: completed,
        habits_total: total,
        score,
      },
      { onConflict: 'user_id,date' }
    )
}

/* =========================================================================
   MAIN PAGE
   ========================================================================= */

type View = 'productivity' | 'journal'

const VIEWS: { id: View; label: string }[] = [
  { id: 'productivity', label: 'Productivity' },
  { id: 'journal', label: 'Five Minute Journal' },
]

const VIEW_KEY = 'task_app_view'

export default function Home() {
  // Productivity is the default; the last-used view (or #journal /
  // #productivity in the URL) is restored after the page loads.
  const [view, setView] = useState<View>('productivity')

  useEffect(() => {
    const fromHash = window.location.hash.replace('#', '')
    if (fromHash === 'journal' || fromHash === 'productivity') {
      setView(fromHash)
      return
    }
    try {
      const saved = localStorage.getItem(VIEW_KEY)
      if (saved === 'journal' || saved === 'productivity') setView(saved)
    } catch {
      /* storage unavailable */
    }
  }, [])

  const switchView = (v: View) => {
    setView(v)
    try {
      localStorage.setItem(VIEW_KEY, v)
    } catch {
      /* storage unavailable */
    }
    history.replaceState(null, '', '#' + v)
  }

  return (
    <div style={styles.page}>
      <div style={styles.container}>
        <h1 style={styles.title}>Task App</h1>

        {/* VIEW TABS */}
        <div style={tabBar}>
          {VIEWS.map((v) => (
            <button
              key={v.id}
              onClick={() => switchView(v.id)}
              style={view === v.id ? tabActive : tabIdle}
            >
              {v.label}
            </button>
          ))}
        </div>

        {view === 'productivity' ? <ProductivityView /> : <iew />}
      </div>
    </div>
  )
}

/** Affirmation + Quote: shown at the top of both views */
function DailyTextRow() {
  return (
    <>
      <div style={span(1)}>
        <AffirmationCard />
      </div>
      <div style={span(2)}>
        <QuoteCard />
      </div>
    </>
  )
}

function ProductivityView() {
  // bumps whenever a task is completed so the Completed card refreshes
  const [taskVersion, setTaskVersion] = useState(0)
  const bumpTasks = () => setTaskVersion((v) => v + 1)
  // bumps after an import so the Tasks card refreshes
  const [importVersion, setImportVersion] = useState(0)

  return (
    <div style={styles.cards}>
      <DailyTextRow />
      <div style={span(3)}>
        <TasksCard onChanged={bumpTasks} refreshKey={importVersion} />
      </div>
      <div style={span(3)}>
        <ImportTasksCard onImported={() => setImportVersion((v) => v + 1)} />
      </div>
      <div style={span(3)}>
        <NotesCard />
      </div>
      <div style={span(3)}>
        <CompletedTasksCard refreshKey={taskVersion} />
      </div>
      <div style={span(3)}>
        <ProjectsCard />
      </div>
      <div style={span(3)}>
        <NotesSearchCard />
      </div>
      <div style={span(3)}>
        <RecapExportCard />
      </div>
    </div>
  )
}

function iew() {
  return (
    <div style={styles.cards}>
      <DailyTextRow />
      <div style={span(3)}>
        <IntentionsCard />
      </div>
      <div style={span(3)}>
        <NotesCard journal />
      </div>
      <div style={span(3)}>
        <DayRatingCard />
      </div>
      <div style={span(3)}>
        <IdeasCard />
      </div>
      <div style={span(3)}>
        <HabitsCard />         
      </div>
      <div style={span(3)}>
        <WeightCard />
      </div>
    </div>
  )
}
    </div>
  )
}

/* =========================================================================
   COLLAPSIBLE CARD
   Every card uses this: colored header with a collapse/expand button.
   Open/closed state is remembered per card in this browser.
   ========================================================================= */

const COLLAPSE_PREFIX = 'card_collapsed_'

function Card({
  title,
  color,
  storageKey,
  children,
}: {
  title: ReactNode
  color: string
  storageKey: string
  children: ReactNode
}) {
  const [collapsed, setCollapsed] = useState(false)

  // restore after load (keeps server and browser renders identical)
  useEffect(() => {
    try {
      setCollapsed(localStorage.getItem(COLLAPSE_PREFIX + storageKey) === '1')
    } catch {
      /* storage unavailable */
    }
  }, [storageKey])

  const toggle = () => {
    const next = !collapsed
    setCollapsed(next)
    try {
      localStorage.setItem(COLLAPSE_PREFIX + storageKey, next ? '1' : '0')
    } catch {
      /* storage unavailable */
    }
  }

  return (
    <div style={card}>
      <div
        style={{
          ...headerStyle(color),
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          borderBottomLeftRadius: collapsed ? 12 : 0,
          borderBottomRightRadius: collapsed ? 12 : 0,
        }}
      >
        <span>{title}</span>
        <button
          onClick={toggle}
          aria-expanded={!collapsed}
          title={collapsed ? 'Open' : 'Collapse'}
          style={collapseBtn}
        >
          {collapsed ? '▸ Open' : '▾ Collapse'}
        </button>
      </div>
      {!collapsed && children}
    </div>
  )
}

/* =========================================================================
   DAILY TEXT (Affirmation + Quote)
   ========================================================================= */

function DailyTextCard({
  title,
  color,
  items,
}: {
  title: string
  color: string
  items: string[]
}) {
  const [text, setText] = useState('')

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>
    const update = () => {
      setText(items[localDayNumber() % items.length])
      timer = setTimeout(update, msUntilMidnight() + 1000)
    }
    update()
    return () => clearTimeout(timer)
  }, [items])

  return (
    <Card storageKey={'daily-' + title} color={color} title={title}>
      <div style={dailyTextBody}>{text}</div>
    </Card>
  )
}

function AffirmationCard() {
  return <DailyTextCard title="Affirmation" color="#ec4899" items={affirmations} />
}

function QuoteCard() {
  return <DailyTextCard title="Quote of the Day" color="#6366f1" items={quotes} />
}

/* =========================================================================
   TASKS
   ========================================================================= */

function TasksCard({
  onChanged,
  refreshKey,
}: {
  onChanged: () => void
  refreshKey: number
}) {
  // add form
  const [title, setTitle] = useState('')
  const [dueDate, setDueDate] = useState('')
  const [status, setStatus] = useState('')
  const [priority, setPriority] = useState('')
  const [frequencyType, setFrequencyType] = useState('once')
  const [intervalDays, setIntervalDays] = useState(3)
  const [weekday, setWeekday] = useState(1)

  // list + filter
  const [tasks, setTasks] = useState<Task[]>([])
  const [startDate, setStartDate] = useState(DEFAULT_START)
  const [endDate, setEndDate] = useState(getTomorrowStr())

  // edit
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editTitle, setEditTitle] = useState('')
  const [editStatus, setEditStatus] = useState('')
  const [editDueDate, setEditDueDate] = useState('')
  const [editPriority, setEditPriority] = useState('')

  const fetchTasks = async () => {
    let query = supabase
      .from('tasks')
      .select('*')
      .eq('completed', false) // open tasks only
      .order('due_date')

    if (startDate) query = query.gte('due_date', startDate)
    if (endDate) query = query.lte('due_date', endDate)

    const { data } = await query
    if (data) setTasks(data)
  }

  useEffect(() => {
    const run = async () => {
      await generateRecurringTasks()
      fetchTasks()
    }
    run()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // refresh when tasks change elsewhere (e.g. an import)
  useEffect(() => {
    if (refreshKey > 0) fetchTasks()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshKey])

  const addTask = async () => {
    if (!title) return

    await supabase.from('tasks').insert([
      {
        title,
        due_date: dueDate || null,
        status,
        priority,
        frequency_type: frequencyType,
        interval_days: frequencyType === 'interval' ? intervalDays : null,
        weekday: frequencyType === 'weekly' ? weekday : null,
      },
    ])

    setTitle('')
    setDueDate('')
    setStatus('')
    fetchTasks()
  }

  const toggleComplete = async (task: Task) => {
    const isCompleting = !task.completed

    await supabase
      .from('tasks')
      .update({
        completed: isCompleting,
        comp_date: isCompleting ? getTodayStr() : null,
      })
      .eq('id', task.id)

    fetchTasks()
    onChanged() // refresh Completed Tasks card
  }

  const startEdit = (task: Task) => {
    setEditingId(task.id)
    setEditTitle(task.title)
    setEditStatus(task.status || '')
    setEditDueDate(task.due_date || '')
    setEditPriority(task.priority || '')
  }

  const saveEdit = async (id: string) => {
    await supabase
      .from('tasks')
      .update({
        title: editTitle,
        status: editStatus,
        due_date: editDueDate || null,
        priority: editPriority,
      })
      .eq('id', id)

    setEditingId(null)
    fetchTasks()
  }

  return (
    <Card storageKey="tasks" color={'#16a34a'} title="Tasks">

      {/* ADD */}
      <div style={section}>
        <div style={wrapRow}>
          <input
            style={input}
            placeholder="Task title"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
          <input
            style={smallInput}
            type="date"
            value={dueDate}
            onChange={(e) => setDueDate(e.target.value)}
          />
          <input
            style={smallInput}
            placeholder="Status"
            value={status}
            onChange={(e) => setStatus(e.target.value)}
          />
          <PrioritySelect value={priority} onChange={setPriority} />
          <select
            style={smallInput}
            value={frequencyType}
            onChange={(e) => setFrequencyType(e.target.value)}
          >
            <option value="once">One-time</option>
            <option value="daily">Daily</option>
            <option value="weekly">Weekly</option>
            <option value="monthly">Monthly</option>
            <option value="interval">Every X days</option>
          </select>

          {frequencyType === 'interval' && (
            <input
              style={smallInput}
              type="number"
              value={intervalDays}
              onChange={(e) => setIntervalDays(Number(e.target.value))}
            />
          )}

          {frequencyType === 'weekly' && (
            <select
              style={smallInput}
              value={weekday}
              onChange={(e) => setWeekday(Number(e.target.value))}
            >
              {WEEKDAYS_SHORT.map((d, i) => (
                <option key={d} value={i}>
                  {d}
                </option>
              ))}
            </select>
          )}

          <button style={addBtn} onClick={addTask}>
            +
          </button>
        </div>
      </div>

      {/* FILTER */}
      <div style={section}>
        <div style={row}>
          <input
            style={smallInput}
            type="date"
            value={startDate}
            onChange={(e) => setStartDate(e.target.value)}
          />
          <input
            style={smallInput}
            type="date"
            value={endDate}
            onChange={(e) => setEndDate(e.target.value)}
          />
          <button style={filterBtn} onClick={fetchTasks}>
            Filter
          </button>
        </div>
      </div>

      {/* LIST */}
      <div style={{ marginTop: 10 }}>
        {tasks.map((task) => (
          <div key={task.id} style={taskRow}>
            <input
              type="checkbox"
              style={{ transform: 'scale(2)', cursor: 'pointer' }}
              checked={task.completed}
              onChange={() => toggleComplete(task)}
            />

            {editingId === task.id ? (
              <>
                <input
                  style={input}
                  value={editTitle}
                  onChange={(e) => setEditTitle(e.target.value)}
                />
                <input
                  style={smallInput}
                  type="date"
                  value={editDueDate}
                  onChange={(e) => setEditDueDate(e.target.value)}
                />
                <input
                  style={smallInput}
                  value={editStatus}
                  onChange={(e) => setEditStatus(e.target.value)}
                />
                <PrioritySelect value={editPriority} onChange={setEditPriority} />
                <button style={filterBtn} onClick={() => saveEdit(task.id)}>
                  Save
                </button>
              </>
            ) : (
              <>
                <span style={{ flex: 2, display: 'flex', gap: 8, alignItems: 'center' }}>
                  <strong>#{task.id}</strong>
                  <strong>{task.title}</strong>
                </span>
                <span
                  style={{
                    width: 70,
                    fontWeight: 500,
                    color: priorityTextColor(task.priority),
                  }}
                >
                  {task.priority || '-'}
                </span>
                <span style={{ flex: 1 }}>{task.due_date || '-'}</span>
                <span style={{ flex: 1 }}>{task.status || '-'}</span>
                <button
                  onClick={() => startEdit(task)}
                  style={{ ...editBtn, background: priorityBgColor(task.priority) }}
                >
                  Edit
                </button>
              </>
            )}
          </div>
        ))}
      </div>
    </Card>
  )
}

/* =========================================================================
   IMPORT TASKS
   CSV file or pasted text. With a header row, columns are matched by name:
   title, due_date, status, priority, frequency, interval_days, weekday.
   Without a header, each line is one task title.
   ========================================================================= */

const IMPORT_TEMPLATE =
  'title,due_date,status,priority,frequency,interval_days,weekday\n' +
  'Call bank re line of credit,2026-11-05,open,high,once,,\n' +
  'Review AP aging,,,medium,weekly,,Mon\n' +
  'Back up laptop,2026-11-01,,low,interval,14,\n'

/** column name aliases -> field */
const IMPORT_COLUMNS: Record<string, string> = {
  title: 'title',
  task: 'title',
  name: 'title',
  due_date: 'due_date',
  due: 'due_date',
  duedate: 'due_date',
  date: 'due_date',
  status: 'status',
  priority: 'priority',
  frequency: 'frequency_type',
  frequency_type: 'frequency_type',
  repeat: 'frequency_type',
  interval_days: 'interval_days',
  interval: 'interval_days',
  every_x_days: 'interval_days',
  weekday: 'weekday',
  day: 'weekday',
}

type ImportRow = {
  title: string
  due_date: string | null
  status: string
  priority: string
  frequency_type: string
  interval_days: number | null
  weekday: number | null
  problem: string // blank = OK to import
}

/** split CSV text into rows of cells; handles quoted cells with commas/quotes */
const parseCsv = (text: string): string[][] => {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let inQuotes = false

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"'
        i++
      } else if (ch === '"') {
        inQuotes = false
      } else {
        cell += ch
      }
    } else if (ch === '"') {
      inQuotes = true
    } else if (ch === ',' || ch === '\t') {
      row.push(cell)
      cell = ''
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
    } else {
      cell += ch
    }
  }
  row.push(cell)
  rows.push(row)

  return rows.filter((r) => r.some((c) => c.trim() !== ''))
}

/** accepts YYYY-MM-DD or M/D/YYYY (Excel style); returns YYYY-MM-DD or null */
const normalizeDate = (s: string): string | null | 'bad' => {
  const v = s.trim()
  if (!v) return null

  let y = 0
  let mo = 0
  let d = 0
  let m = v.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/)
  if (m) {
    y = +m[1]
    mo = +m[2]
    d = +m[3]
  } else {
    m = v.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/)
    if (!m) return 'bad'
    y = m[3].length === 2 ? 2000 + +m[3] : +m[3]
    mo = +m[1]
    d = +m[2]
  }

  // reject impossible dates like 13/45 or 2/30
  const check = new Date(y, mo - 1, d)
  if (check.getFullYear() !== y || check.getMonth() !== mo - 1 || check.getDate() !== d) {
    return 'bad'
  }
  return `${y}-${pad(mo)}-${pad(d)}`
}

const normalizeWeekday = (s: string): number | null | 'bad' => {
  const v = s.trim().toLowerCase()
  if (!v) return null
  if (/^[0-6]$/.test(v)) return Number(v)
  const i = WEEKDAYS_SHORT.findIndex((d) => v.startsWith(d.toLowerCase()))
  return i >= 0 ? i : 'bad'
}

const normalizeFrequency = (s: string) => {
  const v = s.trim().toLowerCase()
  if (!v || v === 'one-time' || v === 'one time' || v === 'none') return 'once'
  if (v.startsWith('every')) return 'interval'
  return v
}

const buildImportRows = (text: string): ImportRow[] => {
  const rows = parseCsv(text)
  if (rows.length === 0) return []

  const headerKeys = rows[0].map((h) => h.trim().toLowerCase().replace(/[\s-]+/g, '_'))
  const hasHeader = headerKeys.some((h) => IMPORT_COLUMNS[h] === 'title')

  // no header: every line is just a title (commas kept as part of the title)
  if (!hasHeader) {
    return text
      .split(/\r?\n/)
      .map((l) => l.replace(/^\s*([-*•]|\d+[.)])\s+/, '').trim()) // strip bullets / numbering
      .filter(Boolean)
      .map((title) => ({
        title,
        due_date: null,
        status: '',
        priority: '',
        frequency_type: 'once',
        interval_days: null,
        weekday: null,
        problem: '',
      }))
  }

  const fields = headerKeys.map((h) => IMPORT_COLUMNS[h] || '')

  return rows.slice(1).map((cells) => {
    const get = (field: string) => {
      const i = fields.indexOf(field)
      return i >= 0 ? (cells[i] ?? '').trim() : ''
    }

    const problems: string[] = []

    const title = get('title')
    if (!title) problems.push('no title')

    const due = normalizeDate(get('due_date'))
    if (due === 'bad') problems.push('bad due date')

    const priority = get('priority').toLowerCase()
    if (priority && !['high', 'medium', 'low'].includes(priority)) {
      problems.push('priority must be high/medium/low')
    }

    const frequency_type = normalizeFrequency(get('frequency_type'))
    if (!['once', 'daily', 'weekly', 'monthly', 'interval'].includes(frequency_type)) {
      problems.push('unknown frequency')
    }

    const intervalRaw = get('interval_days')
    const interval_days = intervalRaw ? Number(intervalRaw) : null
    if (frequency_type === 'interval' && !(interval_days && interval_days > 0)) {
      problems.push('interval needs days')
    }

    const wd = normalizeWeekday(get('weekday'))
    if (wd === 'bad') problems.push('bad weekday')
    if (frequency_type === 'weekly' && wd === null && (due === null || due === 'bad')) {
      problems.push('weekly needs weekday or due date')
    }

    return {
      title,
      due_date: due === 'bad' ? null : due,
      status: get('status'),
      priority,
      frequency_type,
      interval_days: frequency_type === 'interval' ? interval_days : null,
      weekday: frequency_type === 'weekly' && wd !== 'bad' ? wd : null,
      problem: problems.join('; '),
    }
  })
}

function ImportTasksCard({ onImported }: { onImported: () => void }) {
  const [text, setText] = useState('')
  const [rows, setRows] = useState<ImportRow[]>([])
  const [defaultDue, setDefaultDue] = useState('')
  const [fileName, setFileName] = useState('')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')

  const preview = (source: string) => {
    setMsg('')
    setRows(buildImportRows(source))
  }

  const onFile = (file: File | undefined) => {
    if (!file) return
    const reader = new FileReader()
    reader.onload = () => {
      const content = String(reader.result || '')
      setText(content)
      preview(content)
    }
    reader.readAsText(file)
  }

  const downloadTemplate = () => {
    const url = URL.createObjectURL(new Blob([IMPORT_TEMPLATE], { type: 'text/csv' }))
    const a = document.createElement('a')
    a.href = url
    a.download = 'task-import-template.csv'
    document.body.appendChild(a)
    a.click()
    a.remove()
    URL.revokeObjectURL(url)
  }

  const good = rows.filter((r) => !r.problem)
  const bad = rows.length - good.length

  const runImport = async () => {
    if (good.length === 0) return
    setBusy(true)

    const payload = good.map((r) => ({
      title: r.title,
      due_date: r.due_date || defaultDue || null,
      status: r.status,
      priority: r.priority,
      frequency_type: r.frequency_type,
      interval_days: r.interval_days,
      weekday: r.weekday,
    }))

    const { error } = await supabase.from('tasks').insert(payload)
    setBusy(false)

    if (error) {
      setMsg('Import failed: ' + error.message)
      return
    }

    setMsg(
      `Imported ${payload.length} task${payload.length === 1 ? '' : 's'}` +
        (bad ? `. Skipped ${bad} with problems.` : '.')
    )
    setRows([])
    setText('')
    onImported()
  }

  return (
    <Card storageKey="import-tasks" color={'#15803d'} title="Import Tasks">

      <div style={{ padding: 12 }}>
        <div style={{ ...wrapRow, marginBottom: 8 }}>
          {/* the label is the visible button; the real file input is hidden */}
          <label style={uploadBtn}>
            Upload CSV file
            <input
              type="file"
              accept=".csv,.txt,text/csv,text/plain"
              style={{ display: 'none' }}
              onChange={(e) => {
                const file = e.target.files?.[0]
                setFileName(file?.name || '')
                onFile(file)
                e.target.value = '' // allow re-picking the same file
              }}
            />
          </label>
          <span style={{ fontSize: 13, color: '#374151' }}>
            {fileName ? `Loaded: ${fileName}` : 'or paste tasks below'}
          </span>
          <button style={{ ...toggleBtn, margin: 0 }} onClick={downloadTemplate}>
            Download CSV template
          </button>
        </div>

        <textarea
          style={{ ...textarea(110), fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 13 }}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={
            'Paste a list (one task per line) or CSV with a header row:\n' +
            'title,due_date,status,priority,frequency,interval_days,weekday'
          }
        />

        <div style={{ ...wrapRow, marginTop: 8 }}>
          <button style={{ ...filterBtn, marginTop: 0 }} onClick={() => preview(text)}>
            Preview
          </button>
          <span style={{ fontSize: 13, color: '#374151' }}>Due date if blank:</span>
          <input
            style={smallInput}
            type="date"
            value={defaultDue}
            onChange={(e) => setDefaultDue(e.target.value)}
          />
          <button
            style={{
              ...filterBtn,
              marginTop: 0,
              background: good.length ? '#15803d' : '#9ca3af',
              cursor: good.length ? 'pointer' : 'not-allowed',
            }}
            onClick={runImport}
            disabled={busy || good.length === 0}
          >
            {busy
              ? 'Importing…'
              : good.length
              ? `Import ${good.length} task${good.length === 1 ? '' : 's'}`
              : 'Import'}
          </button>
          {rows.length > 0 && (
            <button
              style={{ ...toggleBtn, margin: 0 }}
              onClick={() => {
                setRows([])
                setText('')
                setFileName('')
                setMsg('')
              }}
            >
              Clear
            </button>
          )}
        </div>

        {msg && <div style={{ marginTop: 8, fontSize: 13, color: '#15803d' }}>{msg}</div>}

        {rows.length > 0 && (
          <div style={{ marginTop: 10, overflowX: 'auto' }}>
            <div style={{ fontSize: 13, marginBottom: 4, color: '#374151' }}>
              {good.length} ready{bad ? `, ${bad} will be skipped` : ''}
            </div>
            <table style={importTable}>
              <thead>
                <tr>
                  {['Title', 'Due', 'Status', 'Priority', 'Repeat', 'Check'].map((h) => (
                    <th key={h} style={importCell}>
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr key={i} style={{ background: r.problem ? '#fef2f2' : 'white' }}>
                    <td style={importCell}>{r.title || '—'}</td>
                    <td style={importCell}>{r.due_date || defaultDue || '-'}</td>
                    <td style={importCell}>{r.status || '-'}</td>
                    <td style={{ ...importCell, color: priorityTextColor(r.priority) }}>
                      {r.priority || '-'}
                    </td>
                    <td style={importCell}>
                      {r.frequency_type === 'interval'
                        ? `every ${r.interval_days} days`
                        : r.frequency_type === 'weekly' && r.weekday !== null
                        ? `weekly (${WEEKDAYS_SHORT[r.weekday]})`
                        : r.frequency_type}
                    </td>
                    <td style={{ ...importCell, color: r.problem ? '#dc2626' : '#16a34a' }}>
                      {r.problem || 'OK'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </Card>
  )
}

function PrioritySelect({
  value,
  onChange,
}: {
  value: string
  onChange: (v: string) => void
}) {
  return (
    <select style={smallInput} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">Priority</option>
      <option value="high">High</option>
      <option value="medium">Medium</option>
      <option value="low">Low</option>
    </select>
  )
}

const priorityTextColor = (p?: string | null) =>
  p === 'high' ? '#dc2626' : p === 'medium' ? '#d97706' : p === 'low' ? '#16a34a' : '#6b7280'

const priorityBgColor = (p?: string | null) =>
  p === 'high' ? '#dc2626' : p === 'medium' ? '#f59e0b' : p === 'low' ? '#16a34a' : '#6b7280'

/* =========================================================================
   COMPLETED TASKS
   ========================================================================= */

function CompletedTasksCard({ refreshKey }: { refreshKey: number }) {
  const [startDate, setStartDate] = useState(getTodayStr())
  const [endDate, setEndDate] = useState(getTodayStr())
  const [tasks, setTasks] = useState<Task[]>([])

  const fetchCompleted = async () => {
    let query = supabase
      .from('tasks')
      .select('*')
      .eq('completed', true)
      .order('comp_date', { ascending: false })

    if (startDate) query = query.gte('comp_date', startDate)
    if (endDate) query = query.lte('comp_date', endDate)

    const { data } = await query
    if (data) setTasks(data)
  }

  useEffect(() => {
    fetchCompleted()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [startDate, endDate, refreshKey])

  return (
    <Card storageKey="completed-tasks" color={'#0ea5e9'} title="Completed Tasks">

      <div style={section}>
        <div style={row}>
          <input
            style={smallInput}
            type="date"
            value={startDate}
            onChange={(e) => setStartDate(e.target.value)}
          />
          <input
            style={smallInput}
            type="date"
            value={endDate}
            onChange={(e) => setEndDate(e.target.value)}
          />
          <button style={filterBtn} onClick={fetchCompleted}>
            Filter
          </button>
        </div>

        <div style={{ marginTop: 10 }}>
          {tasks.length === 0 && <div>No completed tasks</div>}

          {tasks.map((task) => (
            <div key={task.id} style={taskRow}>
              <span style={{ flex: 2, display: 'flex', gap: 8 }}>
                <strong>#{task.id}</strong>
                <strong>{task.title}</strong>
              </span>
              <span style={{ flex: 1 }}>{task.comp_date || '-'}</span>
              <span style={{ flex: 1 }}>{task.status || '-'}</span>
            </div>
          ))}
        </div>
      </div>
    </Card>
  )
}

/* =========================================================================
   NOTES
   ========================================================================= */

/** journal tag for a 'YYYY-MM-DD' date, e.g. '2026-11-25' -> '26.11.25 journal' */
const journalTag = (date: string) => `${date.slice(2, 4)}.${date.slice(5, 7)}.${date.slice(8, 10)} journal`

/**
 * Notes card. On the Journal view (journal = true) the tag defaults to
 * 'yy.mm.dd journal' for the chosen date, and only journal notes are listed.
 */
function NotesCard({ journal = false }: { journal?: boolean }) {
  const [noteDate, setNoteDate] = useState(getTodayStr())
  const [note, setNote] = useState('')
  const defaultTag = journal ? journalTag(noteDate) : ''
  const [tag, setTag] = useState(defaultTag)
  const [notes, setNotes] = useState<any[]>([])

  const fetchNotes = async (date: string) => {
    let query = supabase
      .from('dailynotes')
      .select('*')
      .eq('date', date)
      .order('created_at', { ascending: false })

    if (journal) query = query.ilike('tag', '%journal%')

    const { data } = await query
    setNotes(data || [])
  }

  useEffect(() => {
    fetchNotes(noteDate)
    // reset the journal tag to match the chosen date
    if (journal) setTag(journalTag(noteDate))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [noteDate])

  const saveNote = async () => {
    if (!note) return

    const { error } = await supabase
      .from('dailynotes')
      .insert([{ date: noteDate, note, tag }])

    if (error) {
      alert(error.message)
      return
    }

    setNote('')
    setTag(defaultTag)
    fetchNotes(noteDate)
  }

  return (
    <Card storageKey={journal ? 'journal-notes' : 'notes'} color={'#9333ea'} title={journal ? 'Journal Notes' : 'Notes'}>

      <div style={{ padding: 12 }}>
        <div style={{ marginBottom: 10 }}>
          <input
            style={smallInput}
            type="date"
            value={noteDate}
            onChange={(e) => setNoteDate(e.target.value)}
          />
          <input
            style={journal ? { ...smallInput, width: 160 } : smallInput}
            placeholder="tag"
            value={tag}
            onChange={(e) => setTag(e.target.value)}
          />
        </div>

        <textarea
          style={textarea(50)}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder={journal ? 'Write your journal entry...' : 'Write your notes...'}
        />

        {notes.map((n) => (
          <div key={n.id} style={{ marginTop: 10, display: 'flex', gap: 10, alignItems: 'center' }}>
            <div>{n.note}</div>
            {n.tag && <div style={{ fontSize: 12, color: '#9333ea' }}>#{n.tag}</div>}
          </div>
        ))}

        <button style={filterBtn} onClick={saveNote}>
          Save
        </button>
      </div>
    </Card>
  )
}

/* =========================================================================
   INTENTIONS
   ========================================================================= */

function IntentionsCard() {
  const [date, setDate] = useState(getTodayStr())
  const [text, setText] = useState('')
  const [recent, setRecent] = useState<any[]>([])

  const fetchIntentions = async () => {
    const { data: current } = await supabase
      .from('intentions')
      .select('*')
      .eq('date', date)
      .maybeSingle()

    setText(current?.intention || '')

    const { data } = await supabase
      .from('intentions')
      .select('*')
      .order('date', { ascending: false })
      .limit(5)

    if (data) setRecent(data)
  }

  useEffect(() => {
    fetchIntentions()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [date])

  const save = async () => {
    const { error } = await supabase
      .from('intentions')
      .upsert({ date, intention: text }, { onConflict: 'date' })

    if (error) alert(error.message)
    fetchIntentions()
  }

  return (
    <Card storageKey="intention" color={'#f97316'} title="Intention">

      <div style={{ padding: 12 }}>
        <div style={{ marginBottom: 10 }}>
          <input
            style={smallInput}
            type="date"
            value={date}
            onChange={(e) => setDate(e.target.value)}
          />
        </div>

        <div style={fieldLabel}>Today I will...</div>

        <textarea
          style={textarea(120)}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Today I will."
        />

        <button style={filterBtn} onClick={save}>
          Save
        </button>

        <div style={{ marginTop: 20 }}>
          <h4>Last 5 Days</h4>
          {recent.map((item) => (
            <div key={item.id} style={taskRow}>
              <div style={{ width: 100 }}>{item.date}</div>
              <div>{item.intention}</div>
            </div>
          ))}
        </div>
      </div>
    </Card>
  )
}

/* =========================================================================
   RATE THE DAY
   ========================================================================= */

const ratingColor = (r: number) =>
  r <= 3 ? '#ef4444' : r <= 6 ? '#f59e0b' : r <= 8 ? '#3b82f6' : '#22c55e'

function DayRatingCard() {
  const [date, setDate] = useState(getTodayStr())
  const [text, setText] = useState('')
  const [rating, setRating] = useState(0)
  const [recent, setRecent] = useState<any[]>([])

  const fetchRating = async () => {
    const { data } = await supabase
      .from('day_ratings')
      .select('*')
      .eq('rating_date', date)
      .maybeSingle()

    setText(data?.what_went_well || '')
    setRating(data?.rating ?? 0)

    const { data: recentData } = await supabase
      .from('day_ratings')
      .select('*')
      .order('rating_date', { ascending: false })
      .limit(5)

    if (recentData) setRecent(recentData)
  }

  useEffect(() => {
    fetchRating()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [date])

  const save = async () => {
    await supabase
      .from('day_ratings')
      .upsert(
        { rating_date: date, what_went_well: text, rating },
        { onConflict: 'rating_date' }
      )
    await fetchRating()
  }

  return (
    <Card storageKey="rate-the-day" color={'#3b82f6'} title="Rate the Day">

      <div style={{ padding: 12 }}>
        <div style={{ marginBottom: 10 }}>
          <input
            style={smallInput}
            type="date"
            value={date}
            onChange={(e) => setDate(e.target.value)}
          />
        </div>

        <div style={fieldLabel}>What went well</div>

        <textarea
          style={textarea(120)}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="What went well..."
        />

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 12 }}>
          {Array.from({ length: 11 }, (_, i) => (
            <button
              key={i}
              onClick={() => setRating(i)}
              style={{
                width: 32,
                height: 32,
                borderRadius: 6,
                border: rating === i ? '2px solid #3b82f6' : '1px solid #ccc',
                background: 'white',
                cursor: 'pointer',
                fontWeight: 600,
                color: ratingColor(i),
              }}
            >
              {i}
            </button>
          ))}
        </div>

        <button style={filterBtn} onClick={save}>
          Save
        </button>

        <div style={{ marginTop: 20 }}>
          <h4>Last 5 Days</h4>
          {recent.map((item) => (
            <div key={item.id} style={taskRow}>
              <div style={{ width: 100 }}>{item.rating_date}</div>
              <div style={{ width: 50 }}>{item.rating}</div>
              <div>{item.what_went_well}</div>
            </div>
          ))}
        </div>
      </div>
    </Card>
  )
}

/* =========================================================================
   PROJECTS
   ========================================================================= */

function ProjectsCard() {
  const [projects, setProjects] = useState<any[]>([])
  const [showCompleted, setShowCompleted] = useState(false) // hide 100% done by default

  const [name, setName] = useState('')
  const [dueDate, setDueDate] = useState('')
  const [nextStep, setNextStep] = useState('')
  const [percent, setPercent] = useState(0)
  const [atBat, setAtBat] = useState('')

  const fetchProjects = async () => {
    const { data } = await supabase.from('projects').select('*').order('due_date')
    if (data) setProjects(data)
  }

  useEffect(() => {
    fetchProjects()
  }, [])

  const addProject = async () => {
    if (!name) return

    await supabase.from('projects').insert([
      {
        name,
        due_date: dueDate || null,
        next_step: nextStep,
        percent_done: percent,
        at_bat: atBat,
      },
    ])

    setName('')
    setDueDate('')
    setNextStep('')
    setPercent(0)
    setAtBat('')
    fetchProjects()
  }

  /** update one field locally while typing */
  const setLocalField = (id: string, field: string, value: string | number) =>
    setProjects((current) =>
      current.map((p) => (p.id === id ? { ...p, [field]: value } : p))
    )

  /** save one field to the database (on blur) */
  const saveField = async (id: string, field: string, value: string | number) => {
    const { error } = await supabase
      .from('projects')
      .update({ [field]: value })
      .eq('id', id)

    if (error) {
      console.error('Error updating project:', error)
      return
    }
    fetchProjects()
  }

  return (
    <Card storageKey="projects" color={'#0ea5e9'} title="Projects">

      <div style={{ padding: 12 }}>
        {/* ADD */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <input
            style={input}
            placeholder="Project name"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <input
            style={smallInput}
            type="date"
            value={dueDate}
            onChange={(e) => setDueDate(e.target.value)}
          />
          <input
            style={input}
            placeholder="Next step"
            value={nextStep}
            onChange={(e) => setNextStep(e.target.value)}
          />
          <input
            style={smallInput}
            type="number"
            min={0}
            max={100}
            value={percent}
            onChange={(e) => setPercent(Number(e.target.value))}
            placeholder="% done"
          />
          <input
            style={smallInput}
            placeholder="Who's at bat"
            value={atBat}
            onChange={(e) => setAtBat(e.target.value)}
          />
          <button style={addBtn} onClick={addProject}>
            Add Project
          </button>
        </div>

        {/* TOGGLE */}
        <button onClick={() => setShowCompleted((v) => !v)} style={toggleBtn}>
          {showCompleted ? 'Hide Completed' : 'Show Completed'}
        </button>

        {/* LIST */}
        <div style={{ marginTop: 12 }}>
          {projects
            .filter((p) => showCompleted || (p.percent_done ?? 0) < 100)
            .map((p) => (
              <div
                key={p.id}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  padding: '6px 8px',
                  borderBottom: '1px solid #e5e7eb',
                  fontSize: 14,
                  opacity: p.completed ? 0.5 : 1,
                }}
              >
                <div style={{ flex: 2, fontWeight: 500 }}>{p.name}</div>
                <div style={{ width: 90, color: '#6b7280' }}>{p.due_date || '-'}</div>

                {/* NEXT STEP */}
                <div style={{ flex: 3 }}>
                  <input
                    style={cellInput}
                    value={p.next_step ?? ''}
                    onChange={(e) => setLocalField(p.id, 'next_step', e.target.value)}
                    onBlur={(e) => saveField(p.id, 'next_step', e.target.value)}
                  />
                </div>

                {/* % DONE */}
                <div style={{ display: 'flex', alignItems: 'center', gap: 3, width: 80 }}>
                  <input
                    type="number"
                    min={0}
                    max={100}
                    style={{ ...cellInput, width: 50, padding: 4, textAlign: 'right' }}
                    value={p.percent_done ?? 0}
                    onChange={(e) =>
                      setLocalField(p.id, 'percent_done', Number(e.target.value))
                    }
                    onBlur={(e) =>
                      saveField(
                        p.id,
                        'percent_done',
                        Math.min(100, Math.max(0, Number(e.target.value)))
                      )
                    }
                  />
                  <span>%</span>
                </div>

                {/* WHO'S AT BAT */}
                <div style={{ width: 120 }}>
                  <input
                    style={cellInput}
                    value={p.at_bat ?? ''}
                    onChange={(e) => setLocalField(p.id, 'at_bat', e.target.value)}
                    onBlur={(e) => saveField(p.id, 'at_bat', e.target.value)}
                  />
                </div>
              </div>
            ))}
        </div>
      </div>
    </Card>
  )
}

/* =========================================================================
   IDEAS
   ========================================================================= */

const IDEA_CATEGORIES = ['restaurant', 'gift', 'book', 'movie']

function IdeasCard() {
  const [ideas, setIdeas] = useState<any[]>([])
  const [name, setName] = useState('')
  const [category, setCategory] = useState('')
  const [note, setNote] = useState('')
  const [filter, setFilter] = useState('all')

  const fetchIdeas = async () => {
    const { data } = await supabase
      .from('ideas')
      .select('*')
      .order('created_at', { ascending: false })
    if (data) setIdeas(data)
  }

  useEffect(() => {
    fetchIdeas()
  }, [])

  const addIdea = async () => {
    if (!name) return
    await supabase.from('ideas').insert([{ name, category, note }])
    setName('')
    setCategory('')
    setNote('')
    fetchIdeas()
  }

  const deleteIdea = async (id: string) => {
    await supabase.from('ideas').delete().eq('id', id)
    fetchIdeas()
  }

  const filtered =
    filter === 'all'
      ? ideas
      : ideas.filter((i) => (i.category || '').toLowerCase() === filter)

  return (
    <Card storageKey="ideas" color={'#f59e0b'} title="Ideas">

      <div style={{ padding: 12 }}>
        {/* ADD */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <input
            style={input}
            placeholder="Idea"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <select
            style={smallInput}
            value={category}
            onChange={(e) => setCategory(e.target.value)}
          >
            <option value="">Category</option>
            {IDEA_CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {c[0].toUpperCase() + c.slice(1)}
              </option>
            ))}
          </select>
          <input
            style={input}
            placeholder="Notes"
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
          <button style={addBtn} onClick={addIdea}>
            Add Idea
          </button>
        </div>

        {/* FILTERS */}
        <div style={{ marginTop: 10, display: 'flex', gap: 6 }}>
          {['all', ...IDEA_CATEGORIES].map((c) => (
            <button
              key={c}
              onClick={() => setFilter(c)}
              style={{
                fontSize: 12,
                padding: '4px 6px',
                border: '1px solid #ddd',
                borderRadius: 4,
                background: filter === c ? '#f59e0b' : 'white',
                color: filter === c ? 'white' : 'black',
              }}
            >
              {c}
            </button>
          ))}
        </div>

        {/* LIST */}
        <div style={{ marginTop: 12 }}>
          {filtered.map((i) => (
            <div
              key={i.id}
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                padding: '6px 8px',
                borderBottom: '1px solid #eee',
              }}
            >
              <div>
                <div style={{ fontWeight: 500 }}>{i.name}</div>
                <div style={{ fontSize: 12, color: '#6b7280' }}>
                  {i.category} {i.note && `• ${i.note}`}
                </div>
              </div>
              <button onClick={() => deleteIdea(i.id)} style={deleteBtn}>
                X
              </button>
            </div>
          ))}
        </div>
      </div>
    </Card>
  )
}

/* =========================================================================
   HABITS
   ========================================================================= */

const habitFrequencyLabel = (habit: any) => {
  if (habit.frequency_type === 'daily') return 'Daily'
  if (habit.frequency_type === 'interval') return `Every ${habit.interval_days} days`
  if (habit.frequency_type === 'weekly') return WEEKDAYS_SHORT[habit.weekday] ?? ''
  return ''
}

const readFlag = (key: string) => {
  try {
    return localStorage.getItem(key) === 'true'
  } catch {
    return false
  }
}

const writeFlag = (key: string) => {
  try {
    localStorage.setItem(key, 'true')
  } catch {
    /* storage unavailable */
  }
}
function WeightCard() {
  const [date, setDate] = useState(getTodayStr())
  const [weight, setWeight] = useState<string>('')
  const [recent, setRecent] = useState<any[]>([])

  const fetchWeight = async () => {
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return

    const { data } = await supabase
      .from('daily_logs')
      .select('weight')
      .eq('user_id', user.id)
      .eq('date', date)
      .maybeSingle()

    setWeight(data?.weight != null ? String(data.weight) : '')

    const { data: recentData } = await supabase
      .from('daily_logs')
      .select('date, weight')
      .eq('user_id', user.id)
      .not('weight', 'is', null)
      .order('date', { ascending: false })
      .limit(7)

    if (recentData) setRecent(recentData)
  }

  useEffect(() => {
    fetchWeight()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [date])

  const save = async () => {
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return

    const w = weight.trim() ? Number(weight) : null
    const { error } = await supabase
      .from('daily_logs')
      .upsert(
        { user_id: user.id, date, weight: w },
        { onConflict: 'user_id,date' }
      )
    if (error) alert(error.message)
    fetchWeight()
  }

  // trend arrow vs. the previous entry
  const latest = recent[0]
  const prev = recent[1]
  const delta =
    latest && prev && latest.weight != null && prev.weight != null
      ? Number(latest.weight) - Number(prev.weight)
      : null

  return (
    <Card storageKey="weight" color={'#8b5cf6'} title="Weight">
      <div style={{ padding: 12 }}>
        <div style={{ marginBottom: 10 }}>
          <input
            style={smallInput}
            type="date"
            value={date}
            onChange={(e) => setDate(e.target.value)}
          />
        </div>

        <div style={fieldLabel}>Weight (lbs)</div>
        <input
          style={input}
          type="number"
          step="0.1"
          placeholder="e.g. 185.4"
          value={weight}
          onChange={(e) => setWeight(e.target.value)}
        />

        <button style={filterBtn} onClick={save}>
          Save
        </button>

        {delta !== null && (
          <div style={{ marginTop: 10, fontSize: 13, color: '#6b7280' }}>
            {delta > 0 ? '▲' : delta < 0 ? '▼' : '='} {Math.abs(delta).toFixed(1)} lbs vs. previous
          </div>
        )}

        {recent.length > 0 && (
          <div style={{ marginTop: 20 }}>
            <h4>Last 7 entries</h4>
            {recent.map((item) => (
              <div key={item.date} style={taskRow}>
                <div style={{ width: 100 }}>{item.date}</div>
                <div>{Number(item.weight).toFixed(1)} lbs</div>
              </div>
            ))}
          </div>
        )}
      </div>
    </Card>
  )
}
function HabitsCard() {
  const [today, setToday] = useState(getTodayStr())
  const [habits, setHabits] = useState<any[]>([])
  const [logs, setLogs] = useState<any[]>([])

  const [newHabit, setNewHabit] = useState('')
  const [frequencyType, setFrequencyType] = useState('daily')
  const [intervalDays, setIntervalDays] = useState(3)
  const [habitWeekday, setHabitWeekday] = useState(6)

  const [showCelebration, setShowCelebration] = useState(true)

  const fetchHabits = async () => {
    const { data } = await supabase.from('habits').select('*')
    if (data) setHabits(data)

    const { data: logData } = await supabase
      .from('habit_logs')
      .select('*')
      .eq('log_date', getTodayStr())
    if (logData) setLogs(logData)
  }

  // initial load: backfill logs, then fetch
  useEffect(() => {
    const run = async () => {
      await generateHabitLogs()
      fetchHabits()
    }
    run()
  }, [])

  // roll over at midnight
  useEffect(() => {
    const timer = setTimeout(() => {
      setToday(getTodayStr())
      generateHabitLogs().then(fetchHabits)
    }, msUntilMidnight() + 1000)
    return () => clearTimeout(timer)
  }, [today])

  const todayDate = parseLocalDate(today)
  const displayDate = todayDate.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
  })

  const isCompleted = (habitId: string) =>
    logs.find((l) => l.habit_id === habitId && l.log_date === today)?.completed ?? false

  const dueHabits = habits.filter((h) => isHabitDueOn(h, todayDate))
  const sortedHabits = [...dueHabits].sort(
    (a, b) => Number(isCompleted(a.id)) - Number(isCompleted(b.id))
  )
  const allCompleted = dueHabits.length > 0 && dueHabits.every((h) => isCompleted(h.id))

  // DAILY SCORE: completed over due that day
  const completedCount = dueHabits.filter((h) => isCompleted(h.id)).length
  const totalCount = dueHabits.length
  const score = totalCount > 0 ? Math.round((completedCount / totalCount) * 100) : 0

  // Keep daily_logs in sync with today's habit completion
  useEffect(() => {
    if (totalCount === 0) return
    upsertDailyScore(today, completedCount, totalCount)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [completedCount, totalCount, today])

  // celebration (original behavior): fires once per day when all due habits are done
  const alreadyShownToday = readFlag('celebration_' + today)
  const shouldCelebrate = allCompleted && showCelebration && !alreadyShownToday

  useEffect(() => {
    if (allCompleted && !alreadyShownToday) writeFlag('celebration_' + today)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allCompleted])

  const toggleHabit = async (habitId: string) => {
    const todayStr = getTodayStr()

    const { data: log } = await supabase
      .from('habit_logs')
      .select('*')
      .eq('habit_id', habitId)
      .eq('log_date', todayStr)
      .maybeSingle()

    if (!log) {
      // no log yet for today: create it already checked
      await supabase
        .from('habit_logs')
        .insert([{ habit_id: habitId, log_date: todayStr, completed: true }])
    } else {
      await supabase
        .from('habit_logs')
        .update({ completed: !log.completed })
        .eq('id', log.id)
    }

    fetchHabits()
  }

  const addHabit = async () => {
    if (!newHabit) return

    await supabase.from('habits').insert([
      {
        name: newHabit,
        frequency_type: frequencyType,
        interval_days: frequencyType === 'interval' ? intervalDays : null,
        weekday: frequencyType === 'weekly' ? habitWeekday : null,
        start_date: today,
      },
    ])

    setNewHabit('')
    fetchHabits()
  }

  const deleteHabit = async (id: string) => {
    await supabase.from('habit_logs').delete().eq('habit_id', id)
    await supabase.from('habits').delete().eq('id', id)
    fetchHabits()
  }

  return (
    <Card storageKey="habits" color={'#22c55e'} title={<>Habits — {displayDate}</>}>

      <div style={{ padding: 12 }}>

        {/* DAILY SCORE */}
        {totalCount > 0 && (
          <div
            style={{
              textAlign: 'center',
              marginBottom: 14,
              padding: '10px 12px',
              background: score === 100 ? '#dcfce7' : '#f9fafb',
              border: '1px solid #e5e7eb',
              borderRadius: 10,
            }}
          >
            <div
              style={{
                fontSize: 28,
                fontWeight: 700,
                color: ratingColor(Math.round(score / 10)),
                lineHeight: 1.1,
              }}
            >
              {completedCount} of {totalCount} = {score}
            </div>
            <div style={{ fontSize: 12, color: '#6b7280', marginTop: 2 }}>
              Today's habit score
            </div>
          </div>
        )}

        {/* CELEBRATION */}
        {shouldCelebrate && (
          <div style={{ textAlign: 'center', marginBottom: 20 }}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src="/fireworks.gif"
              alt="celebration"
              style={{ maxHeight: 200, objectFit: 'contain', borderRadius: 12 }}
            />
            <div style={{ marginTop: 10, fontWeight: 600 }}>All habits complete! 🔥</div>
            <button style={filterBtn} onClick={() => setShowCelebration(false)}>
              Done celebrating 🙂
            </button>
          </div>
        )}

        {/* ADD HABIT */}
        <div style={{ marginTop: 10 }}>
          <input
            style={input}
            placeholder="New habit"
            value={newHabit}
            onChange={(e) => setNewHabit(e.target.value)}
          />

          <div style={{ marginTop: 8, display: 'flex', gap: 8, alignItems: 'center' }}>
            <select
              style={smallInput}
              value={frequencyType}
              onChange={(e) => setFrequencyType(e.target.value)}
            >
              <option value="daily">Daily</option>
              <option value="interval">Every X Days</option>
              <option value="weekly">Specific Day</option>
            </select>
            <button style={addBtn} onClick={addHabit}>
              +
            </button>
          </div>

          {frequencyType === 'interval' && (
            <div style={{ marginTop: 8 }}>
              <input
                style={smallInput}
                type="number"
                min="1"
                value={intervalDays}
                onChange={(e) => setIntervalDays(Number(e.target.value))}
              />
              <span style={{ marginLeft: 6 }}>days</span>
            </div>
          )}

          {frequencyType === 'weekly' && (
            <div style={{ marginTop: 8 }}>
              <select
                style={smallInput}
                value={habitWeekday}
                onChange={(e) => setHabitWeekday(Number(e.target.value))}
              >
                {WEEKDAYS_LONG.map((d, i) => (
                  <option key={d} value={i}>
                    {d}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>

        {/* LIST */}
        <div style={{ marginTop: 8, display: 'flex', flexWrap: 'wrap', gap: 10 }}>
          {sortedHabits.map((habit) => {
            const done = isCompleted(habit.id)
            return (
              <div
                key={habit.id}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 8,
                  padding: '6px 10px',
                  borderRadius: 9,
                  background: done ? '#dcfce7' : '#f3f4f6',
                  border: '1px solid #e5e7eb',
                  flex: '0 0 auto',
                  whiteSpace: 'nowrap',
                }}
              >
                <input
                  type="checkbox"
                  checked={done}
                  onChange={() => toggleHabit(habit.id)}
                  style={{ transform: 'scale(1.2)' }}
                />
                <span style={{ textDecoration: done ? 'line-through' : 'none' }}>
                  {habit.name || ''}
                </span>
                <span style={{ fontSize: 11, color: '#6b7280' }}>
                  {habitFrequencyLabel(habit)}
                </span>
                <button
                  onClick={() => {
                    if (confirm('Delete this habit?')) deleteHabit(habit.id)
                  }}
                  style={habitDeleteBtn}
                >
                  ×
                </button>
              </div>
            )
          })}
        </div>
      </div>
    </Card>
  )
}

/* =========================================================================
   SEARCH NOTES
   ========================================================================= */

function NotesSearchCard() {
  const [date, setDate] = useState('')
  const [tag, setTag] = useState('')
  const [keyword, setKeyword] = useState('')
  const [taskId, setTaskId] = useState('')
  const [results, setResults] = useState<any[]>([])
  const [error, setError] = useState('')

  const search = async () => {
    let query = supabase
      .from('dailynotes')
      .select('*')
      .order('date', { ascending: false })

    if (date.trim()) query = query.eq('date', date.trim())
    if (tag.trim()) query = query.ilike('tag', `%${tag.trim()}%`)
    if (keyword.trim()) query = query.ilike('note', `%${keyword.trim()}%`)
    if (taskId.trim()) query = query.eq('task_id', taskId.trim())

    const { data, error } = await query
    setError(error ? error.message : '')
    setResults(data || [])
  }

  return (
    <Card storageKey="search-notes" color={'#6366f1'} title="Search Notes">

      <div style={{ padding: 12 }}>
        <div style={wrapRow}>
          <input
            style={smallInput}
            type="date"
            value={date}
            onChange={(e) => setDate(e.target.value)}
          />
          <input
            style={smallInput}
            placeholder="tag"
            value={tag}
            onChange={(e) => setTag(e.target.value)}
          />
          <input
            style={input}
            placeholder="keyword"
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
          />
          <input
            style={smallInput}
            placeholder="task #"
            value={taskId}
            onChange={(e) => setTaskId(e.target.value)}
          />
          <button style={filterBtn} onClick={search}>
            Search
          </button>
        </div>

        <div style={{ marginTop: 15 }}>
          {error && <div style={{ color: '#dc2626' }}>Error: {error}</div>}
          {!error && results.length === 0 && <div>No results</div>}

          {results.map((n) => (
            <div key={n.id} style={taskRow}>
              <div style={{ width: 90 }}>
                {n.date ? parseLocalDate(n.date).toLocaleDateString() : ''}
              </div>
              <div style={{ flex: 1, display: 'flex', gap: 8 }}>
                <div>{n.note}</div>
                {n.tag && <span style={tagPill}>#{n.tag}</span>}
                {n.task_id && (
                  <span style={{ fontSize: 11, color: '#555' }}>task:{n.task_id}</span>
                )}
              </div>
            </div>
          ))}
        </div>
      </div>
    </Card>
  )
}

/* =========================================================================
   EXPORT DAILY RECAP
   Completed tasks, new tasks, notes, day rating and intention for a date
   range, as one Markdown recap to download or copy into the daily log.
   ========================================================================= */

function RecapExportCard() {
  const [startDate, setStartDate] = useState(getTodayStr())
  const [endDate, setEndDate] = useState(getTodayStr())
  const [preview, setPreview] = useState('')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')

  const buildRecap = async () => {
    setBusy(true)
    setMsg('')

    // local-day window for created_at (timestamp) filtering
    const rangeStart = parseLocalDate(startDate)
    const rangeEnd = parseLocalDate(endDate)
    rangeEnd.setDate(rangeEnd.getDate() + 1)

    const [doneRes, newRes, notesRes, ratingsRes, intentRes] = await Promise.all([
      supabase
        .from('tasks')
        .select('*')
        .eq('completed', true)
        .gte('comp_date', startDate)
        .lte('comp_date', endDate)
        .order('comp_date'),
      supabase
        .from('tasks')
        .select('*')
        .is('parent_id', null) // skip auto-generated recurring copies
        .gte('created_at', rangeStart.toISOString())
        .lt('created_at', rangeEnd.toISOString())
        .order('created_at'),
      supabase
        .from('dailynotes')
        .select('*')
        .gte('date', startDate)
        .lte('date', endDate)
        .order('created_at'),
      supabase
        .from('day_ratings')
        .select('*')
        .gte('rating_date', startDate)
        .lte('rating_date', endDate),
      supabase
        .from('intentions')
        .select('*')
        .gte('date', startDate)
        .lte('date', endDate),
    ])

    const err =
      doneRes.error || newRes.error || notesRes.error || ratingsRes.error || intentRes.error
    if (err) {
      setBusy(false)
      setMsg('Error: ' + err.message)
      return ''
    }

    const done: any[] = doneRes.data || []
    const added: any[] = (newRes.data || []).map((t: any) => ({
      ...t,
      added_date: toDateStr(new Date(t.created_at)),
    }))
    const notes: any[] = notesRes.data || []
    const ratings: any[] = ratingsRes.data || []
    const intents: any[] = intentRes.data || []

    // every date in range that has something
    const dates = Array.from(
      new Set([
        ...done.map((t) => t.comp_date),
        ...added.map((t) => t.added_date),
        ...notes.map((n) => n.date),
        ...ratings.map((r) => r.rating_date),
        ...intents.map((i) => i.date),
      ])
    )
      .filter(Boolean)
      .sort()

    const range = startDate === endDate ? startDate : `${startDate} to ${endDate}`
    let md = `# Daily Recap: ${range}\n`

    if (dates.length === 0) {
      md += `\n_No tasks done or added, and no notes, rating or intention recorded._\n`
    }

    for (const d of dates) {
      md += `\n## ${formatLongDay(d)}\n`

      const intent = intents.find((i) => i.date === d)
      if (intent?.intention) {
        md += `\n### Intention\n${intent.intention.trim()}\n`
      }

      const dayDone = done.filter((t) => t.comp_date === d)
      md += `\n### Tasks Done (${dayDone.length})\n`
      if (dayDone.length === 0) md += `- none\n`
      dayDone.forEach((t) => {
        const extras = [t.priority, t.status].filter(Boolean).join(', ')
        md += `- #${t.id} ${t.title}${extras ? ` (${extras})` : ''}\n`
      })

      const dayAdded = added.filter((t) => t.added_date === d)
      md += `\n### New Tasks Added (${dayAdded.length})\n`
      if (dayAdded.length === 0) md += `- none\n`
      dayAdded.forEach((t) => {
        const extras = [
          t.priority,
          t.status,
          t.due_date ? `due ${t.due_date}` : '',
          t.frequency_type && t.frequency_type !== 'once' ? t.frequency_type : '',
          t.completed ? 'done' : '',
        ]
          .filter(Boolean)
          .join(', ')
        md += `- #${t.id} ${t.title}${extras ? ` (${extras})` : ''}\n`
      })

      const dayNotes = notes.filter((n) => n.date === d)
      if (dayNotes.length > 0) {
        md += `\n### Notes\n`
        dayNotes.forEach((n) => {
          const text = String(n.note || '').trim().replace(/\n+/g, ' ')
          md += `- ${text}${n.tag ? ` #${n.tag}` : ''}\n`
        })
      }

      const r = ratings.find((x) => x.rating_date === d)
      if (r) {
        md += `\n### Day Rating: ${r.rating ?? '-'}/10\n`
        if (r.what_went_well) md += `What went well: ${r.what_went_well.trim()}\n`
      }
    }

    setPreview(md)
    setBusy(false)
    return md
  }

  const download = async () => {
    const md = await buildRecap()
    if (!md) return

    const name =
      startDate === endDate ? `recap-${startDate}.md` : `recap-${startDate}_to_${endDate}.md`
    const url = URL.createObjectURL(new Blob([md], { type: 'text/markdown' }))
    const a = document.createElement('a')
    a.href = url
    a.download = name
    document.body.appendChild(a)
    a.click()
    a.remove()
    URL.revokeObjectURL(url)
    setMsg('Downloaded ' + name)
  }

  const copy = async () => {
    const md = await buildRecap()
    if (!md) return
    try {
      await navigator.clipboard.writeText(md)
      setMsg('Copied to clipboard')
    } catch {
      setMsg('Copy blocked. Select the preview text and copy it.')
    }
  }

  return (
    <Card storageKey="export-recap" color={'#0f766e'} title="Export Daily Recap">

      <div style={{ padding: 12 }}>
        <div style={{ ...row, flexWrap: 'wrap', alignItems: 'center' }}>
          <input
            style={smallInput}
            type="date"
            value={startDate}
            onChange={(e) => setStartDate(e.target.value)}
          />
          <input
            style={smallInput}
            type="date"
            value={endDate}
            onChange={(e) => setEndDate(e.target.value)}
          />
          <button style={{ ...filterBtn, marginTop: 0 }} onClick={buildRecap} disabled={busy}>
            Preview
          </button>
          <button
            style={{ ...filterBtn, marginTop: 0, background: '#0f766e' }}
            onClick={download}
            disabled={busy}
          >
            Download .md
          </button>
          <button
            style={{ ...filterBtn, marginTop: 0, background: '#475569' }}
            onClick={copy}
            disabled={busy}
          >
            Copy
          </button>
        </div>

        {msg && <div style={{ marginTop: 8, fontSize: 13, color: '#0f766e' }}>{msg}</div>}

        {preview && (
          <textarea
            readOnly
            value={preview}
            style={{
              ...textarea(260),
              marginTop: 10,
              fontFamily: 'ui-monospace, Menlo, monospace',
              fontSize: 13,
            }}
          />
        )}
      </div>
    </Card>
  )
}

/* =========================================================================
   STYLES
   ========================================================================= */

const styles: Record<string, CSSProperties> = {
  page: {
    background: '#e5e7eb',
    minHeight: '100vh',
    display: 'flex',
    justifyContent: 'center',
    paddingTop: 40,
    color: '#d01880',
  },
  container: {
    background: '#f3f4f6',
    padding: 20,
    width: '100%',
    maxWidth: 1100,
    margin: '0 auto',
    color: '#c21313',
  },
  title: {
    textAlign: 'center',
    marginBottom: 20,
  },
  cards: {
    display: 'grid',
    gridTemplateColumns: 'repeat(3, 1fr)',
    gap: 20,
  },
}

const tabBar: CSSProperties = {
  display: 'flex',
  justifyContent: 'center',
  gap: 8,
  marginBottom: 20,
}

const tabBase: CSSProperties = {
  padding: '10px 18px',
  borderRadius: 999,
  fontSize: 15,
  fontWeight: 600,
  cursor: 'pointer',
}

const tabActive: CSSProperties = {
  ...tabBase,
  background: '#111827',
  color: 'white',
  border: '1px solid #111827',
}

const tabIdle: CSSProperties = {
  ...tabBase,
  background: 'white',
  color: '#374151',
  border: '1px solid #d1d5db',
}

const collapseBtn: CSSProperties = {
  background: 'rgba(255,255,255,0.2)',
  color: 'white',
  border: '1px solid rgba(255,255,255,0.5)',
  borderRadius: 6,
  padding: '3px 8px',
  fontSize: 12,
  fontWeight: 600,
  cursor: 'pointer',
  whiteSpace: 'nowrap',
}

/** grid cell spanning n of the 3 columns */
const span = (n: 1 | 2 | 3): CSSProperties => ({ gridColumn: `span ${n}`, marginBottom: 20 })

const headerStyle = (color: string): CSSProperties => ({
  background: color,
  color: 'white',
  padding: '10px 12px',
  borderTopLeftRadius: 12,
  borderTopRightRadius: 12,
  fontWeight: 600,
})

const card: CSSProperties = {
  border: '1px solid #ddd',
  borderRadius: 12,
  background: '#fff',
  overflow: 'hidden',
  boxShadow: '0 10px 25px rgba(0,0,0,0.2)',
}

const section: CSSProperties = { padding: '12px 16px' }

const row: CSSProperties = { display: 'flex', gap: 8, marginTop: 10 }

const wrapRow: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  gap: 6,
  alignItems: 'center',
}

const input: CSSProperties = {
  flex: 1,
  padding: 8,
  borderRadius: 6,
  border: '1px solid #ccc',
}

const smallInput: CSSProperties = {
  width: 120,
  padding: 8,
  borderRadius: 6,
  border: '1px solid #ccc',
}

const cellInput: CSSProperties = {
  width: '100%',
  padding: '4px 6px',
  border: '1px solid #d1d5db',
  borderRadius: 4,
  boxSizing: 'border-box',
}

const textarea = (height: number): CSSProperties => ({
  width: '100%',
  height,
  padding: 10,
  borderRadius: 8,
  border: '1px solid #ccc',
  resize: 'vertical',
})

const fieldLabel: CSSProperties = { marginBottom: 6, fontWeight: 500 }

const dailyTextBody: CSSProperties = {
  height: 200,
  padding: 16,
  fontStyle: 'italic',
  fontSize: 15,
  lineHeight: 1.5,
  textAlign: 'center',
}

const taskRow: CSSProperties = {
  display: 'flex',
  gap: 10,
  padding: 8,
  border: '1px solid #eee',
  borderRadius: 6,
  marginTop: 6,
}

const tagPill: CSSProperties = {
  background: '#f3e8ff',
  color: '#9333ea',
  padding: '2px 6px',
  borderRadius: 12,
  fontSize: 10,
}

const addBtn: CSSProperties = {
  background: '#22c55e',
  color: 'white',
  border: 'none',
  padding: '0 12px',
  borderRadius: 6,
}

const filterBtn: CSSProperties = {
  background: '#3b82f6',
  color: 'white',
  border: 'none',
  padding: '8px 12px',
  borderRadius: 6,
  marginTop: 10,
}

const editBtn: CSSProperties = {
  padding: '4px 8px',
  borderRadius: 4,
  border: 'none',
  cursor: 'pointer',
  fontSize: 12,
  color: 'white',
}

const deleteBtn: CSSProperties = {
  background: '#ef4444',
  color: 'white',
  border: 'none',
  padding: '4px 8px',
  borderRadius: 6,
  cursor: 'pointer',
}

const toggleBtn: CSSProperties = {
  marginTop: 10,
  marginBottom: 8,
  padding: '4px 8px',
  borderRadius: 4,
  border: '1px solid #e5e7eb',
  background: 'white',
  cursor: 'pointer',
  fontSize: 12,
}

const uploadBtn: CSSProperties = {
  display: 'inline-block',
  background: '#15803d',
  color: 'white',
  padding: '8px 14px',
  borderRadius: 6,
  fontWeight: 600,
  fontSize: 14,
  cursor: 'pointer',
}

const importTable: CSSProperties = {
  width: '100%',
  borderCollapse: 'collapse',
  fontSize: 13,
  color: '#111827',
}

const importCell: CSSProperties = {
  border: '1px solid #e5e7eb',
  padding: '4px 6px',
  textAlign: 'left',
}

const habitDeleteBtn: CSSProperties = {
  marginLeft: 6,
  width: 18,
  height: 18,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  background: '#000000',
  color: 'white',
  border: 'none',
  borderRadius: 4,
  cursor: 'pointer',
  fontSize: 12,
  lineHeight: 1,
}

/* =========================================================================
   DATA
   NOTE: keep your existing `quotes` and `affirmations` arrays here.
   They are unchanged by this update — I've left them out of this file
   to keep it short. Paste your existing arrays back in at this spot.
   ========================================================================= */

const quotes: string[] = [
  // ← paste your existing quotes array content here (unchanged)
  
"Bitterness is like a cancer that enters the soul.— Sir Terry Waite",
"The true test of character is not how much we know how to do, but how we behave when we don’t know what to do.— John Holt",
"It’s better to be at the bottom of a ladder you want to climb than halfway up one you don’t.—Ricky Gervais",
"The biggest temptation is to settle for too little.— Thomas Merton",
"Everybody wants to be famous, but nobody wants to do the work. I live by that. You grind hard so you can play hard. At the end of the day, you put all the work in, and eventually it’ll pay off. It could be in a year, it could be in 30 years. Eventually, your hard work will pay off.— Michael Hart",
"Every action you take is a vote for the type of person you wish to become.— James Clear",
"You pray for the hungry. Then you feed them. That’s how prayer works.—Pope Francis",
"I would like to show the world today as an ant sees it, and tomorrow as the moon sees it.—Hannah Hoch",
"Write this down, young man. Life has been extremely, I say extremely, kind.— Margaret Gorman",
"What you are, you are by accident of birth; what I am, I am by myself.— Ludwig van Beethoven",
"Never allow a person to tell you no who doesn’t have the power to say yes.—Eleanor Roosevelt",
"When I hear somebody sigh, ‘Life is hard,’ I am always tempted to ask, ‘Compared to what?'—Sydney J. Harris",
"If you do every job like you’re going to do it for the rest of your life, that’s when you get noticed.—Mary Barra",
"Anyone who has spent any time in space will love it for the rest of their lives. I achieved my childhood dream of the sky.— Valentina Tereshkova",
"Your messaging should convey, ‘Here’s why you would be so lucky if you got me,’ instead of ‘I really wanted it,’ which we all tend to do.—Barbara Corcoran",
"I know you’ve heard it a thousand times before. But it’s true— hard work pays off. If you want to be good, you have to practice, practice, practice. If you don’t love something, then don’t do it.—Ray Bradbury",
"All medicine is like that. It came from someone who dared.— Dr. William DeVries",
"The American city should be a collection of communities where every member has a right to belong. It should be a place where every man feels safe on his streets and in the house of his friends.— Lyndon Johnson",
"I knew all the rules but the rules did not know me.— Eddie Vedder",
"It was the first evidence to me that we’d changed the world.— John Shepherd-Barron",
"The things that scare you only make you better and stronger.—Octavia Spencer",
"The more I want to get something done, the less I call it work.— Richard Bach",
"It’s a hard, lonely feeling, to be completely yourself in front of strangers.— Michael Che",
"The first step is clearly defining what it is you’re after, because without knowing that, you’ll never get it.— Halle Berry",
"Take the opportunity to learn from your mistakes: find the cause of your problem and eliminate it. Don’t try to be perfect; just be an excellent example of being human.— Tony Robbins",
"I’m not the next Usain Bolt or Michael Phelps … I’m the first Simone Biles.—Simone Biles",
"My mother thinks I am the best. And I was raised to always believe what my mother tells me— Diego Maradona",
"You would be amazed what the ordinary guy knows.—Matt Drudge",
"You are never too good for anything. Always be willing to do everything.— Thomas Parkinson",
"Do as much homework as you can. Learn everybody’s job and don’t just settle.—Michael B. Jordan",
"Those who don’t believe in magic will never find it.— Roald Dahl",
"There is no such thing as accident; it is fate misnamed.— Napoleon Bonaparte",
"The function of leadership is to produce more leaders, not more followers.—Ralph Nader",
"You can overcome anything, if and only if you love something enough— Lionel Messi",
"God works a miracle— William Bradford",
"The man who moves a mountain begins by carrying away small stones.— Confucius",
"To make others less happy is a crime. To make ourselves unhappy is where all crime starts.— Roger Ebert",
"Opportunities multiply as they are seized.—Sun Tzu",
"People who think they know everything are a great annoyance to those of us who do.— Isaac Asimov",
"Give me a place to stand, and a lever long enough, and I will move the world.—Archimedes",
"People will forget what you said, people will forget what you did, but people will never forget how you made them feel.— Maya Angelou",
"I am not afraid of an army of lions led by a sheep; I am afraid of an army of sheep led by a lion.—Alexander the Great",
"We’re born alone. We do need each other. It’s lonely to really effectively live your life, and anyone you can get help from or give help to, that’s part of your obligation.—Bill Murray",
"Failure is a badge of honor. It means you risked failure. And if you don’t risk failure, you’re never going to do anything that’s different from what you’ve already done or what somebody else has done.—Charlie Kaufman",
"This is not just a job. This is a passion. Connecting people, connecting the world, making a difference. How many jobs can say I made the world better today? We do that every single day.—Ed Bastian",
"A delayed game is eventually good, but a rushed game is forever bad.— Shigeru Miyamoto",
"It’s a gift to exist, and with existence comes suffering. There’s no escaping that.—Stephen Colbert",
"I believe ambition is not a dirty word. It’s just believing in yourself and your abilities. Imagine this: What would happen if we were all brave enough to be a little bit more ambitious? I think the world would change.— Reese Witherspoon",
"Certain things in life are more important than the usual crap that everyone strives for.— James Taylor",
"Logic will get you from A to B. Imagination will take you everywhere.— Albert Einstein",
"If you feel safe in the area you’re working in, you’re not working in the right area. Always go a little further into the water than you feel you’re capable of being in. Go a little bit out of your depth. And when you don’t feel that your feet are quite touching the bottom, you’re just about in the right place to do something exciting.— David Bowie",
"If you can’t fail, you can never get better.— Benedict Cumberbatch",
"It took me a long time not to judge myself through someone else’s eyes.—Sally Field",
"The best protection any woman can have … is courage.—Elizabeth Cady Stanton",
"I have captured the light and arrested its flight. The sun itself shall draw my pictures.— Louis Daguerre",
"It’s beautiful when you watch something good happen to somebody when it’s well deserved.— Jennifer Lawrence",
"You can’t teach anybody anything, only make them realize the answers are already inside them.— Galileo Galilei",
"Talk sense to a fool and he calls you foolish.—Euripides",
"If you love what you do and are willing to do what it takes, it’s within your reach.— Steve Wozniak",
"Troubles are often the tools by which God fashions us for better things.—Henry Ward Beecher",
"To love means loving the unlovable. To forgive means pardoning the unpardonable. Faith means believing the unbelievable. Hope means hoping when everything seems hopeless.—Gilbert K. Chesterton",
"The world promises you comfort, but you were not made for comfort. You were made for greatness.— Pope Benedict XVI",
"Memory is original events combined with every other time you’ve remembered that event. This is why therapy’s helpful.—Becky Kennedy",
"If opportunity doesn’t knock, build a door.— Milton Berle",
"It’s easy to fool the eye but it’s hard to fool the heart.— Al Pacino",
"It is not the strongest of the species that survive, nor the most intelligent, but the one most responsive to change.—Charles Darwin",
"Success is getting what you want. Happiness is wanting what you get.—Ingrid Bergman",
"You are on the eve of a complete victory. You can’t go wrong. The world is behind you.—Josephine Baker",
"Holding on to anger is like grasping a hot coal with the intent of throwing it at someone else; you are the one who gets burned.— Anonymous",
"Criticism is something we can avoid easily by saying nothing, doing nothing, and being nothing.— Aristotle",
"Don’t let what you don’t know scare you, because it can become your greatest asset. And if you do things without knowing how they have always been done, you’re guaranteed to do them differently.— Sara Blakely",
"An innovation will get traction only if it helps people get something that they’re already doing in their lives done better.—Clayton Christensen",
"Nursing encompasses an art, a humanistic orientation, a feeling for the value of the individual, and an intuitive sense of ethics, and of the appropriateness of action taken.— Myrtle Aydelotte",
"It seems to me that to be peaceful and content, you don’t have to know precisely what you want. It may even be better if you don’t. But I think you do need to be very clear what you DON’T want, and steadfast in the not-doing of those things.—Sandra Boynton",
"It was the ultimate dream. But the idea of a young black American like me owning a Cadillac? It seemed too far-fetched.— Dick Gidron",
"You are a Universe of Universes And your Soul a source of Songs.— Ruben Dario",
"Don’t live the same year 75 times and call it a life.—Robin Sharma",
"If there is no struggle, there is no progress.— Frederick Douglas",
"Think about me every now and then, old friend.— John Lennon",
"We must never be afraid to go too far, for success lies just beyond.— Marcel Proust",
"There is no list of rules. There is one rule. The rule is: There are no rules.—Shonda Rhimes",
"I would rather have one article a day of this sort; and these 10 or 20 lines might readily represent a whole day’s hard work in the way of concentrated, intense thinking and revision, polish of style, weighing of words.—Joseph Pulitzer",
"Winners are the ones who really listen to the truth of their hearts.— Sylvester Stalone",
"With everything that has happened to you, you can either feel sorry for yourself or treat what has happened as a gift. Everything is either an opportunity to grow or an obstacle to keep you from growing. You get to choose.— Wayne Dyer",
"If you’re too rigid in your thinking you may miss some wonderful opportunities for storytelling.— Vince Gilligan",
"Education is not the filling of a pail, but the lighting of a fire.— William Butler Yeats",
"Before you can make a dream come true, you must first have one.— Ronald McNair",
"Business is built on relationships, relationships are built on trust, and the foundation of trust is honesty.—Various",
"Far better is it to dare mighty things, to win glorious triumphs, even though checkered by failure, than to rank with those poor spirits who neither enjoy much nor suffer much, because they live in a gray twilight that knows not victory nor defeat.—Theodore Roosevelt",
"What we do is more important than what we say or what we say we believe.—bell hooks",
"Sometimes all you need is 20 seconds of insane courage—Matt Damon",
"Be passionate and bold. Always keep learning. You stop doing useful things if you don’t learn.—Satya Nadella",
"The chief cause of failure is substituting what you want most for what you want now.—Zig Ziglar",
"If you know exactly what you want to be, you need to spend as much time as possible with people who are actually that already.—Gary Vaynerchuk",
"You never know what worse luck your bad luck has saved you from.—Cormac McCarthy",
"Leadership is the art of getting someone else to do something you want done because he wants to do it.—Dwight Eisenhower",
"If it wasn’t hard, everyone would do it. It’s the hard that makes it great.—Tom Hanks",
"Sometimes your mistakes are you biggest virtues. You learn so much from the mistake. Those things that you think are the worst thing that’s happening to you can somehow turn around and be the greatest opportunity.—Nicole Kidman",
"Get into what your kids are into. How miserable would it be to always be anti-popular stuff like ‘ughhhh you seriously like Taylor Swift?'—Joel Willis",
"Life is not easy for any of us. But what of that? We must have perseverance and, above all, confidence in ourselves. We must believe we are gifted for something and that this thing must be attained.—Marie Curie",
"We hold our heads high, despite the price we have paid, because freedom is priceless.—Lech Walesa",
"It’s always better to shock people and change people’s expectations than to give them exactly what they think you can do.—Jonah Hill",
"I think happiness is overrated. Satisfied, at peace-those would be more realistic goals.— Brad Pitt",
"It is not very often that an opportunity comes knocking. But when it does, you’d better be bathed and dressed and ready to answer its call.—Jyoti Arora",
"To understand the heart and mind of a person, look not at what he has already achieved, but at what he aspires to do.—Kahlil Gibran",
"Diligence is the mother of good luck.— Benjamin Franklin",
"The rung of a ladder was never meant to rest upon, but only to hold a man’s foot long enough to enable him to put the other somewhat higher.— Thomas Huxley",
"Thousands of candles can be lighted from a single candle. Happiness never decreases by being shared.— Gautama Buddha",
"It’s hard work to make a four-minute program look effortless and elegant.— Katarina Witt",
"I would rather five people knew my work and thought it was good work than five million knew me and were indifferent.— Colin Firth",
"Someday is not a day of the week.—Janet Dailey",
"If everything seems under control, you’re not going fast enough.—Mario Andretti",
"An important attribute of success is to be yourself. Never hide what makes you, you.— Indra Nooyi",
"What is harder than rock, or softer than water? Yet soft water hollows out hard rock. Persevere.—Ovid",
"My pain may be the reason for somebody’s laugh. But my laugh must never be the reason for somebody’s pain.— Charlie Chaplin",
"Don’t worry about failure; you only have to be right once.— Drew Houston",
"A lot of times, people look at the negative side of what they feel they can’t do. I always look on the positive side of what I can do.— Chuck Norris",
"I tend to think you’re fearless when you recognize why you should be scared of things, but do them anyway.—Christian Bale",
"Success … is built on the foundation of courage, hard work and individual responsibility. Despite what some would have us believe, success is not built on resentment and fears.— Susana Martinez",
"I’ve been absolutely terrified every moment of my life— and I’ve never let it keep me from doing a single thing I wanted to do.—Georgia O’Keeffe",
"I practice my saxophone three hours a day. I’m not saying I’m particularly special, but if you do something three hours a day for forty years, you get pretty good at it.— Kenny G",
"Smooth seas do not make skillful sailors.— African proverb",
"I know the price of success: dedication, hard work and an unremitting devotion to the things you want to see happen.— Frank Lloyd Wright",
"I think one day you’ll find that you’re the hero you’ve been looking for.—Jimmy Stewart",
"If all I do in my life is soothe someone’s spirit with a song , then let me do that and I’m happy.— Gladys Knight",
"Life becomes easier when you learn to accept the apology you never got.—R. Brault",
"There are times in all of our lives when a reliance on gut or intuition just seems more appropriate when a particular course of action just feels right. And, interestingly I’ve discovered it’s in facing life’s most important decisions that intuition seems the most indispensable.—Tim Cook",
"All labor that uplifts humanity has dignity and importance.— Martin Luther King Jr.",
"You may think using Google’s great, but I still think it’s terrible.— Larry Page",
"It’s tough to get out of bed to do roadwork at 5 a.m. when you’ve been sleeping in silk pajamas.—Marvin Hagler",
"There is no security on the Earth, there is only opportunity.— Douglas MacArthur",
"Everyone’s like, ‘overnight sensation.’ It’s not overnight. It’s years of hard work.—Margot Robbie",
"The worth of a life is not determined by a single failure or a solitary success.— Kevin Kline",
"When we are no longer able to change a situation— we are challenged to change ourselves.—Viktor E. Frankl",
"Only the weak are cruel. Gentleness can only be expected from the strong.— Leo Buscaglia",
"For small creatures such as we, the vastness is bearable only through love.— Carl Sagan",
"Build something 100 people love, not something 1 million people kind of like.— Brian Chesky",
"Once you replace negative thoughts with positive ones, you’ll start having positive results.— Willie Nelson",
"Don’t write what you think people want to read. Find your voice and write about what’s in your heart.— Quentin Tarantino",
"Life is what we make it, always has been, always will be.— Grandma Moses",
"There is overwhelming evidence that the higher the level of self-esteem, the more likely one will be to treat others with respect, kindness, and generosity.— Nathaniel Branden",
"It’s a good place when all you have is hope and not expectations.— Danny Boyle",
"Good things come to obsessive compulsives who fixate.—Kieran Culkin",
"It is easier to build strong children than to repair broken men.—Frederick Douglass",
"You can’t be afraid of what people are going to say, because you’re never going to make everyone happy.—Selena Gomez",
"Waking up in truth is so much better than living in a lie.—Idris Elba",
"Instead of looking at the past, I put myself ahead 20 years and try to look at what I need to do now in order to get there then.—Diana Ross",
"People seldom do what they believe in. They do what is convenient, and then repent.—Bob Dylan",
"Everybody wants to be famous, but nobody wants to do the work. I live by that. You grind hard so you can play hard. At the end of the day, you put all the work in, and eventually it’ll pay off. It could be in a year, it could be in 30 years. Eventually, your hard work will pay off.—Kevin Hart",
"Anything in life worth having is worth working for.— Andrew Carnegie",
"Life is short, and the world is wide.— Simon Raven",
"I felt that one had better die fighting against injustice than to die like a dog or rat in a trap. I had already determined to sell my life as dearly as possible if attacked. I felt if I could take one lyncher with me, this would even up the score a little bit.—Ida B. Wells",
"There are two ways of spreading light: to be the candle or the mirror that reflects it.—Edith Wharton",
"How old would you be if you didn’t know how old you are?— Satchel Paige",
"When you find an idea that you just can’t stop thinking about, that’s probably a good one to pursue.—Josh James",
"We each come by the gifts we have to offer by an infinite series of influences and lucky breaks we can never fully understand.—MacKenzie Scott",
"Everyone thinks of changing the world, but no one thinks of changing himself.— Leo Tolstoy",
"Economics is like the Dutch language. I’m told it makes sense, but I have my doubts.—John Oliver",
"Ultimately, you just have one life. You never know unless you try. And you never get anywhere unless you ask.— Kate Winslet",
"We are all ordinary. We are all boring. We are all spectacular. We are all shy. We are all bold. We are all heroes. We are all helpless. It just depends on the day.—Brad Meltzer",
"Think of how stupid the average person is, and realize half of them are stupider than that.— George Carlin",
"Some of the world’s greatest feats were accomplished by people not smart enough to know they were impossible.— Doug Larson",
"Take wrong turns. Talk to strangers. Open unmarked doors. And if you see a group of people in a field, go find out what they are doing. Do things without always knowing how they’ll turn out.—Randall Munroe",
"I’m intimidated by the fear of being average.— Taylor Swift",
"Always be a first-rate version of yourself instead of a second-rate version of somebody else.—Judy Garland",
"The history of the world is the history of a few people who had faith in themselves.— Swami Vivekananda",
"The one thing you’re most reluctant to tell. That’s where the comedy is.— Mike Birbiglia",
"Doubt is a killer. You just have to know who you are and what you stand for.— Jennifer Lopez",
"Basically, the first half of life is writing the text, and the second half is writing the commentary on that text.—Richard Rohr",
"Great artists steal’ is … about finding inspiration in the work of others, then using it as a starting point for original creative output.— Adam J. Kurtz",
"Don’t count the days, make the days count.—Muhammad Ali",
"You must not only aim right, but draw the bow with all your might.— Henry David Thoreau",
"Your days are numbered. Use them to throw open the windows of your soul to the sun. If you do not, the sun will soon set, and you with it.—Marcus Aurelius",
"I have already lost touch with a couple of people I used to be.—Joan Didion",
"Fear of looking stupid is the No. 1 killer of dreams. The worst part? The people who make you feel stupid are usually the ones least qualified to judge someone else’s life.—Anthony Moore",
"I’ve grown most not from victories but from setbacks. If winning is God’s reward, then losing is how he teaches us.—Serena Williams",
"Life is 10 percent what happens to me and 90 percent of how I react to it.— Charles Swindoll",
"A successful man is one who can lay a firm foundation with the bricks others have thrown at him.— David Brinkley",
"I don’t know what the future may hold, but I know who holds the future.—Ralph Abernathy",
"People always fall in love with the most perfect aspects of each other’s personalities. Who wouldn’t? Anybody can love the most wonderful parts of another person. But that’s not the clever trick. The really clever trick is this: Can you accept the flaws?—Elizabeth Gilbert",
"Being an optimist after you’ve got the very thing you want doesn’t count.— Ken Hubbard",
"I can say the willingness to get dirty has always defined us as an nation, and it’s a hallmark of hard work and a hallmark of fun, and dirt is not the enemy.— Mike Rowe",
"I’ll tell you what bravery really is. Bravery is just determination to do a job that you know has to be done.—Audie Murphy",
"Always look for the fool in the deal. If you don’t find one, it’s you.— Mark Cuban",
"If everyone is thinking alike, then somebody isn’t thinking.—General George S. Patton",
"No matter what people tell you, words and ideas can change the world.— Robin Williams",
"Philosophy is like trying to open a safe with a combination lock: each little adjustment of the dials seems to achieve nothing, only when everything is in place does the door open.— Ludwig Wittgenstein",
"I am not a product of my circumstances. I am a product of my decisions.—Stephen Covey",
"Victory has a hundred fathers and defeat is an orphan.— John F. Kennedy",
"If you hear the dogs, keep going. If you see the torches in the woods, keep going. If there’s shouting after you, keep going. Don’t ever stop. Keep going. If you want a taste of freedom, keep going.— Araminta Ross (later known as Harriet Tubman)",
"Art, in itself, is an attempt to bring order out of chaos.—Stephen Sondheim",
"Reality is created by the mind; we can change our reality by changing our mind.—Plato",
"Grant me courage to serve others; For in service there is true life.—Cesar Chavez",
"Anyone with two tunics should share with him who has none.— John the Baptist",
"A pessimist sees the difficulty in every opportunity; an optimist sees the opportunity in every difficulty.— Sir Winston Churchill",
"What I’ve learned from running is that the time to push hard is when you’re hurting like crazy and you want to give up. Success is often just around the corner.—James Dyson",
"Do you really want to look back on your life and see how wonderful it could have been had you not been afraid to live it?—Caroline Myss",
"The secret of a happy marriage is finding the right person. You know they’re right if you love to be with them all the time.—Julia Child",
"Flaming enthusiasm, backed by horse-sense and persistence, is the quality that most frequently makes for success.— Dale Carnegie",
"God loves us beyond comprehension, and we cannot diminish God’s love for us.— Saint Peter",
"What gets celebrated gets replicated.— Bradley Cooper",
"The best way to predict the future is to invent it.— Alan Kay",
"Everyone you meet in life is fighting a battle you know nothing about.—Unknown original",
"If you look around the room, and you’re the smartest person in the room, you’re in the wrong room.— Lorne Michaels",
"Being polite and grateful will make people more inclined to help you. And if people are willing to help you, you may accidentally get something you want.— Jason Sudeikis",
"If people knew how hard I worked to achieve my mastery, it wouldn’t seem so wonderful after all.— Michaelengo",
"If you want to change who you are, you have to change what you do.—Jude Law",
"The best time to plant a tree was 20 years ago. The second best time is now.— Anonymous",
"Bridge the age gap. For younger people, find a way to spend time with older people. For the more silver-haired among us, I’m telling you: Find a few things the young kids are into — music, tech, sports — and check them out.—Mike Erwin",
"I’m not afraid of storms, for I’m learning how to sail my ship.—Mary Louise Alcott",
"Today a reader, tomorrow a leader.— Margaret Fuller",
"Freedom lies in being bold.—Robert Frost",
"I will take the subway and look at certain women and think ‘God, that woman’s story will never be told. How come that lady doesn’t get a movie about her?— Natasha Lyonne",
"If you focus on results you’ll never change. If you focus on change, you’ll get results.— Jack Dixon",
"Empty your mind, be formless. Shapeless, like water. If you put water into a cup, it becomes the cup. You put water into a bottle and it becomes the bottle. You put it in a teapot it becomes the teapot. Now, water can flow or it can crash. Be water, my friend.— Bruce Lee",
"Complexity kills. It sucks the life out of developers, it makes products difficult to plan, build and test, it introduces security challenges, and it causes end-user and administrator frustration.— Ray Ozzie",
"When one door closes another door opens; but we so often look so long and so regretfully upon the closed door, that we do not see the ones which open for us.— Alexander Graham Bell",
"The greatest lesson that I learned in all of this is that you have to start. Start now, start here, and start small. Keep it Simple.— Jack Dorsey",
"The crisis of today is the joke of tomorrow.—H.G. Wells",
"Either America will destroy ignorance or ignorance will destroy the United States.—W. E. B. Du Bois",
"It would be wonderful if I can inspire others, who are struggling to realize their dreams, to say: If this country kid could do it, let me keep slogging away.— Douglas Englebart",
"Everything you’ve ever wanted is on the other side of fear.— George Addair",
"Sometimes you can only find heaven by slowly backing away from hell.—Carrie Fisher",
"I’ve got to give props to the Jesuit priests.— Neil deGrasse Tyson",
"If God took the trouble to tell us eight hundred times to be glad and rejoice, He must want us to do it— Eleanor Hodgman Porter",
"That’s the best part of the whole thing, is the people that we’ve met along the way. We’ve met some wonderful, wonderful people and we wouldn’t have otherwise.— Pearl Dion",
"Conditions are never perfect. ‘Someday’ is a disease that will take your dreams to the grave with you…. If it’s important to you and you want to do it ‘eventually,’ just do it and correct course along the way.— Tim Ferriss",
"Whatever you do, don’t wake up at 65 years old and think about what you should have done with your life.— George Clooney",
"My soul is that of a drummer…. I didn’t do it to become rich and famous. I did it because it was the love of my life.— Ringo Starr",
"Just keep going. Everybody gets better if they keep at it.— Ted Williams",
"There can be no greater gift than that of giving one’s time and energy to help others without expecting anything in return.— Nelson Mandela",
"Good luck has its storm— George Lucas",
"Faith moves mountains, but you have to keep pushing while you’re praying.— Mason Cooley",
"No failure means no risk, which means nothing new—Richard Branson",
"I’m a big believer in the power of inexperience. It was the greatest asset I had when I started TFA. If I had known at the outset how hard it was going to be, I might never have started.—Wendy Kopp",
"Who sows virtue reaps honor.—Leonardo da Vinci",
"So often, people are working hard at the wrong thing. Working on the right thing is probably more important than working hard.—Caterina Fake",
"I think of doing a series as very hard work. But then I’ve talked to coal miners, and that’s really hard work.—William Shatner",
"Life is a daring adventure or it is nothing at all.— Helen Keller",
"Whenever you read a good book, somewhere in the world a door opens to allow in more light.— Vera Nazarian",
"To see we must forget the name of the thing we are looking at.—Claude Monet",
"I didn’t like the idea of being foolish, but I learned pretty soon that it was essential to fail and be foolish.—Daniel Day-Lewis",
"I hate that word: lucky. It cheapens a lot of hard work.—Peter Dinklage",
"Even when I was close to defeat I rose to my feet—Dr. Dre",
"Happiness is an inside job.— Anonymous",
"I was literally just doing my job.— Stanislav Petrov",
"All good ideas start out as bad ideas, that’s why it takes so long.— Steven Spielberg",
"The world has never had a good definition of the word liberty, and the American people, just now, are much in want of one.— Abraham Lincoln",
"I wanted a perfect ending. Now I’ve learned, the hard way, that some poems don’t rhyme, and some stories don’t have a clear beginning, middle and end.—Gilda Radner",
"Giving up smoking is the easiest thing in the world. I know because I’ve done it thousands of times.— Mark Twain",
"Only eyes washed by tears can see clearly.— Louis Mann",
"You have to learn the rules to be able to know how to break them.— Keira Knightley",
"The meaning of life is to find your gift. The purpose of life is to give it away.— Pablo Picasso",
"You are never too old to set another goal or to dream a new dream.— Les Brown",
"The essence of strategy is choosing what not to do.—Michael Porter",
"Let me tell you the secret that has led me to my goals: my strength lies solely in my tenacity.— Louis Pasteur",
"Your employees come first. And if you treat your employees right, guess what? Your customers come back.— Herb Kelleher",
"Success isn’t determined by how many times you win, but by how you play the week after you lose.— Pele",
"I am happy because I’m grateful. I choose to be grateful. That gratitude allows me to be happy.—Will Arnett",
"The true secret of happiness lies in taking a genuine interest in all the details of daily life.—William Morris",
"I would rather die of passion than of boredom.— Vincent Van Gogh",
"The impossible exists only until we find a way to make it possible—Mike Horn",
"Boredom is a lack of crazy. It’s a lack of creativity. Invention. Innovation. If you’re bored, blame yourself.—Katelyn S. Irons",
"The greatest danger in times of turbulence is not the turbulence; it is to act with yesterday’s logic.— Peter Drucker",
"Never let anyone define you. You are the only person who defines you. No one can speak for you. Only you speak for you. You are your only voice.— Terry Crews",
"Be so good they can’t ignore you.— Steve Martin",
"Nothing in all the world is more dangerous than sincere ignorance and conscientious stupidity.— Martin Luther King",
"The only way to win is to learn faster than anyone else.—Eric Ries",
"God doesn’t require us to succeed, he only requires that you try.— Mother Teresa",
"May I never be complete. May I never be content. May I never be perfect.—Chuck Palahniuk",
"Instead of wondering when your next vacation is, maybe you should set up a life you don’t need to escape from.— Seth Godin",
"The greatest test of courage on earth is to bear defeat without losing heart.— Robert Green Ingersoll",
"It isn’t hard to be good from time to time in sports. What is tough, is being good every day.— Willie Mays",
"Death is very likely the single best invention of life. It’s life’s change agent; it clears out the old to make way for the new. Right now, the new is you. But someday, not too long from now, you will gradually become the old and be cleared away. Sorry to be so dramatic, but it’s quite true. Your time is limited, so don’t waste it living someone else’s life.— Steve Jobs",
"Have no fear of perfection. You’ll never reach it.—Salvador Dali",
"The most common way people give up their power is by thinking they don’t have any.—Alice Walker",
"The person who agrees with you 80 percent of the time is an 80 percent friend, not a 20 percent enemy.— President Reagan",
"The thing about smart people is that they seem like crazy people to dumb people.—Stephen Hawking",
"People have confused playing devil’s advocate with being intelligent.— Cecily Strong",
"Winning is not everything, but wanting to win is.— Vince Lombardi",
"The minute you start caring about what other people think, is the minute you stop being yourself.—Meryl Streep",
"Optimism is the one quality more associated with success and happiness than any other.— Brian Tracy",
"People who say it cannot be done should not interrupt those who are doing it.— George Bernard Shaw",
"My only goal is to stay focused on my craft and make sure my life is as sharp as it can be to attack any character that is given to me.—Michael K. Williams",
"If you’re ever thinking, Oh, but I’m a waste of space and I’m a burden, remember: that also describes the Grand Canyon. Why don’t you have friends and family take pictures of you from a safe distance? Revel in your majestic profile?— Maria Bamford",
"If everybody loves you, something is wrong. Find at least one enemy to keep you alert.—Paulo Coelho",
"[T]he world is more malleable than you think and it’s waiting for you to hammer it into shape.—Bono",
"Yes, I am a dreamer. For a dreamer is one who can find his way by moonlight, and see the dawn before the rest of the world.— Oscar Wilde",
"Our heart knows what our mind has forgotten— it knows the sacred that is within all that exists, and through a depth of feeling we can once again experience this connection, this belonging.— Llewellyn Vaughan-Lee",
"Always make a total effort, even when the odds are against you.— Arnold Palmer",
"Life doesn’t run away from nobody. Life runs at people.— Joe Frazier",
"The last 10 percent it takes to launch something takes as much energy as the first 90 percent.— Rob Kalin",
"Don’t let life discourage you; everyone who got where he is had to begin where he was.— Richard L. Evans",
"Greatness is a lot of small things done well. Day after day, workout after workout, obedience after obedience, day after day.— Ray Lewis",
"Risk more than others think is safe. Dream more than others think is practical.—Howard Schultz",
"Next time you think you are important, try ordering somebody else’s dog around.—Will Rogers",
"I made a resolve then that I was going to amount to something if I could. And no hours, nor amount of labor, nor amount of money would deter me from giving the best that there was in me. And I have done that ever since, and I win by it. I know.— Harlan Sanders",
"If you see a bandwagon, it’s too late.—James Goldsmith",
"Everyone has a plan ’til they get punched in the mouth.— Mike Tyson",
"I’ve missed more than 9000 shots in my career. I’ve lost almost 300 games. 26 times, I’ve been trusted to take the game winning shot and missed. I’ve failed over and over and over again in my life. And that is why I succeed.— Michael Jordan",
"One, don’t believe everything that’s written about you. Two, don’t pick up too many checks.— George Babe Ruth",
"Before you speak, run this through your head: Is what I’m about to say true? Is it helpful? Is it inspiring? Is it necessary? Is it kind? If you cannot answer yes to these questions, then don’t say it, don’t tweet it, don’t write it.—Beret Guidera",
"You can and should set your own limits and clearly articulate them. This takes courage, but it is also liberating and empowering, and often earns you new respect.—Rosalind Brewer",
"Every vision is a joke until the first man accomplishes it; once realized, it becomes commonplace.— Robert Goddard",
"Don’t be afraid your life will end; be afraid that it will never begin.— Grace Hansen",
"When you meet somebody for the first time, you’re not meeting them. You’re meeting their representative.— Chris Rock",
"Not everything that can be counted counts, and not everything that counts can be counted.— William Bruce Cameron",
"We always honor our people when they die; we’ve got to honor them while we’re still alive.—Biz Markie",
"Live your life as an Exclamation rather than an Explanation— Isaac Newton",
"It’s easy to do nothing, but your heart breaks a little more every time you do.— Mark Ruffalo",
"Pressure is a privilege. It only comes to those who earn it.— Billie Jean King",
"There will come a time when you believe everything is finished. That will be the beginning.—Louis L’Amour",
"The truth is, everyone is going to hurt you. You just got to find the ones worth suffering for.— Bob Marley",
"Give me a stock clerk with a goal, and I will give you a man who will make history. Give me a man without a goal, and I will give you a stock clerk.— James Cash Penny",
"I shall never pay a dollar of your unjust penalty.— Susan B. Anthony",
"My first job was washing dishes in the basement of a nursing home for $2.10 an hour, and I learned as much about the value of hard work there as I ever did later.—Douglas Preston",
"Understand well as I may, my comprehension can only be an infinitesimal fraction of all I want to understand.— Ada Lovelace",
"When you are not willing to fully receive, you are training the universe not to give to you! It’s simple: if you aren’t willing to receive your share, it will go to someone else who is.—T. Harv Eker",
"You’re going to fall down, but the world doesn’t care how many times you fall down, as long as it’s one fewer than the numbers of times you get back up.— Aaron Sorkin",
"You do this because you like it, you think what you’re making is beautiful. And if you think it’s beautiful, maybe they think it’s beautiful.— Lou Reed",
"We are less bored than our ancestors were, but we are more afraid of boredom.—Bertrand Russell",
"Luck? I don’t know anything about luck. I’ve never banked on it, and I’m afraid of people who do. Luck to me is something else: hard work, and realizing what is opportunity and what isn’t.— Lucille Ball",
"Don’t aspire to make a living, aspire to make a difference.—Denzel Washington",
"It’s good to learn from your mistakes. It’s better to learn from other people’s mistakes.— Warren Buffett",
"Every man dies. Not every man really lives.—William Wallace",
"I feel like if it’s not scaring you, you’re doing it wrong.—Anna Kendrick",
"You don’t become what you want, you become what you believe.— Oprah Winfrey",
"There is no element of genius without some form of madness.— Leonardo DiCaprio",
"Sometimes you have to wander a bit, and do what you don’t want to in order to figure out what it is you’re supposed to do.— Larry David",
"Life always offers you a second chance. It is called tomorrow.— Dylan Thomas",
"To scale, do things that don’t scale.—Reid Hoffman",
"Normal is not something to aspire to, it’s something to get away from.— Jodie Foster",
"Sometimes your joy is the source of your smile, but sometimes your smile can be the source of your joy.—Thich Nhat Hanh",
"Men give me credit for some genius. All the genius I have lies in this; when I have a subject in hand, I study it profoundly. Day and night it is before me. My mind becomes pervaded with it. Then the effort that I have made is what people are pleased to call the fruit of genius. It is the fruit of labor and thought.— Alexander Hamilton",
"Time is life itself, and life resides in the human heart.— Michael Ende",
"The big money is not in the buying and selling … but in the waiting.— Charlie Munger",
"Gratitude is not only the greatest of virtues, but the parent of all the others.—Marcus Tullius Cicero",
"Someone once said, ‘Adversity introduces a man to himself.’ For some reason, that’s scary, but most people discover that adversity does make them stronger.—Max Cleland",
"I can’t tell you which one is right. But I can tell you which one is more fun.— Phil Knight",
"The lessons aren’t about wealth or fame or working harder and harder. The clearest message that we get from this 75-year study is this: Good relationships keep us happier and healthier. Period.—Dr. Robert Waldinger",
"I put instant coffee in a microwave oven and almost went back in time.— Steven Wright",
"The best way out is always through.— Robert Frost",
"If you want to lift yourself up, lift up someone else.— Booker T. Washington",
"Still and all, why bother? Here’s my answer. …—Kurt Vonnegut",
"In every good marriage, it helps sometimes to be a little deaf.—Ruth Bader Ginsburg",
"People think I’m an overnight success. No. It’s just that you all found me overnight.— Leslie Jones",
"To bring about change, you must not be afraid to take the first step. We will fail when we fail to try.—Rosa Parks",
"If you think you are too small to make a difference, try sleeping with a mosquito.—Dalai Lama",
"There is only one boss: the customer. And he can fire everybody in the company, from the chairman on down, simply by spending his money somewhere else.—Sam Walton",
"I always want to say to people who want to be rich and famous: ‘try being rich first’. See if that doesn’t cover most of it.—Bill Murray",
"We don’t want to suffer. We don’t want to feel discomfort. So the whole time, we’re living our lives in a very comfortable area. There’s no growth in that.— David Goggins",
"It’s better for people to miss you than to have seen too much of you.— Edward Norton",
"Forget about style; worry about results.—Bobby Orr",
"St. Francis of Assisi taught me that there is a wound in the Creation and that the greatest use we could make of our lives was to ask to be made a healer of it.— Alan Paton",
"My motto was always to keep swinging. Whether I was in a slump or feeling badly or having trouble off the field, the only thing to do was keep swinging.—Hank Aaron",
"Developing a good work ethic is key. Apply yourself at whatever you do, whether you’re a janitor or taking your first summer job, because that work ethic will be reflected in everything you do in life.—Tyler Perry",
"The road to success is not easy to navigate, but with hard work, drive, and passion, it’s possible to achieve the American dream.—Tommy Hilfiger",
"I don’t like to gamble, but if there’s one thing I’m willing to bet on, it’s myself.—Beyoncé",
"Nobody in life gets exactly what they thought they were going to get. But if you work really hard and you’re kind, amazing things will happen.—Conan O’Brien",
"Pray as though everything depended on God. Work as though everything depended on you.— Saint Augustine",
"If you don’t fall how are you going to know what getting up is like.— Stephen Curry",
"Frankly, it’s time for a new generation of leaders.—Senator Mitt Romney.",
"To be a Christian means to forgive the inexcusable because God has forgiven the inexcusable in you.— C. S. Lewis",
"I always prefer to believe the best of everybody, it saves so much trouble.—Rudyard Kipling",
"This is it. This is life, the one you get.—Jeff Barry"


]

const affirmations: string[] = [
  // ← paste your existing affirmations array content here (unchanged)
  "I am worthy of love and respect.",
"I choose to focus on what I can control.",
"Every challenge is an opportunity to grow.",
"I believe in my ability to achieve my goals.",
"I am grateful for the abundance in my life.",
"I am capable of creating the life I desire.",
"I trust in the process of life.",
"Each day is filled with new possibilities.",
"I am deserving of success and happiness.",
"My body is strong and capable.",
"I am open to learning and growing every day.",
"I am confident in my abilities.",
"I release what no longer serves me.",
"I am resilient and can handle anything that comes my way.",
"I am surrounded by love and support.",
"I choose to be positive and optimistic.",
"I am a magnet for success and good fortune.",
"I am grateful for my health and well-being.",
"I am becoming the best version of myself.",
"I am open to receiving abundance in all forms.",
"I am worthy of all the good things life has to offer.",
"I choose to focus on my strengths.",
"My mind is clear, focused, and energized.",
"I am grateful for today’s opportunities.",
"I radiate confidence and positivity.",
"I attract success and prosperity into my life.",
"I am in control of my thoughts and emotions.",
"Each day, I am more aligned with my purpose.",
"I am capable of achieving anything I set my mind to.",
"I choose happiness and joy in every moment.",
"I am proud of all my accomplishments.",
"I trust myself and my abilities.",
"I am grateful for the love and kindness in my life.",
"I am open to new experiences and opportunities.",
"I choose to let go of fear and embrace love.",
"I am creating a life I love, one step at a time.",
"My potential is limitless.",
"I am deserving of a happy, healthy relationship.",
"I am a source of inspiration to others.",
"My life is filled with love, joy, and abundance.",
"I embrace change and trust that everything is unfolding for my highest good.",
"I am confident in my ability to overcome challenges.",
"I am grateful for my family, friends, and support system.",
"I attract positive energy into my life.",
"I trust that everything is happening for my highest good.",
"I am deserving of success, love, and happiness.",
"I am the creator of my own destiny.",
"I believe in myself and my abilities.",
"I choose to focus on the good in my life.",
"I am a powerful creator of my own reality.",
"I attract love, abundance, and joy into my life.",
"I am grateful for the present moment and the opportunities it holds.",
"Every day, I am becoming more successful and fulfilled.",
"I am surrounded by positive and supportive people.",
"I embrace challenges as opportunities to grow.",
"I am a magnet for success, happiness, and fulfillment.",
"I trust in my ability to make the right decisions.",
"I am worthy of love, joy, and abundance.",
"I release the past and embrace the future with excitement.",
"My mind is filled with positive and uplifting thoughts.",
"I attract abundance into every aspect of my life.",
"I am grateful for all the blessings in my life.",
"I am worthy of all the good that life has to offer.",
"I trust that the universe is working in my favor.",
"I am proud of who I am and all that I have accomplished.",
"I am capable of achieving greatness.",
"I choose to be kind to myself and others.",
"I am in control of my own happiness.",
"I trust in my ability to create a fulfilling life.",
"I choose to focus on the positive in every situation.",
"I am grateful for my journey and the lessons it has taught me.",
"I am worthy of love, success, and abundance.",
"My life is filled with endless possibilities.",
"I choose to live a life filled with love and joy.",
"I attract positive experiences and opportunities into my life.",
"I trust that everything is unfolding perfectly for me.",
"I am deserving of all the good that life has to offer.",
"I am worthy of love, joy, and success.",
"I trust in my ability to overcome any obstacle.",
"I am grateful for my health, wealth, and happiness.",
"I am worthy of all the good things that are coming my way.",
"My mind is focused and clear.",
"I choose to be positive and optimistic about my future.",
"I am open to new opportunities and possibilities.",
"I am worthy of success and happiness.",
"Each day is filled with new opportunities to grow and learn.",
"I choose to be happy, healthy, and successful.",
"I trust that the universe is guiding me toward my highest good.",
"I am grateful for all the love and support in my life.",
"I am deserving of all the good things that life has to offer.",
"I choose to focus on what I can control and let go of the rest.",
"I am in control of my thoughts, feelings, and actions.",
"I trust in my ability to create the life I desire.",
"I am confident in my ability to achieve my goals.",
"I am worthy of success, love, and happiness."

]
