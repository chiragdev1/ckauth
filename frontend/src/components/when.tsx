import { timeAgo } from '@/lib/time.ts'

// "2 hours ago", with the exact time on hover and for assistive tech that reads <time>
export function When({ value }: { value: string }) {
  const exact = new Date(value).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' })
  return <time dateTime={value} title={exact}>{timeAgo(value)}</time>
}
