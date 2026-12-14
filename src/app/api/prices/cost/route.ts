import { NextRequest, NextResponse } from 'next/server'
import { fetchProductCostInsight } from '@/lib/server/moa'

// 上游 MOA ProductCost 偶爾很慢；moa.ts 內有 20s 時間預算，這裡留足餘裕避免 504。
export const maxDuration = 60

export async function GET(req: NextRequest) {
  const searchParams = req.nextUrl.searchParams
  const cropName = searchParams.get('crop') || ''

  if (!cropName.trim()) {
    return NextResponse.json({ error: '缺少 crop 參數', insight: null }, { status: 400 })
  }

  const result = await fetchProductCostInsight(cropName)

  if (result.error) {
    // 上游失敗時降級回應（200 + degraded），不要以 502 讓前端與監控報錯。
    return NextResponse.json(
      {
        insight: null,
        degraded: true,
        warning: `product cost upstream unavailable: ${result.error}`,
      },
      {
        status: 200,
        headers: {
          // Keep degraded responses short-lived so recovery is picked up quickly.
          'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=300',
        },
      }
    )
  }

  return NextResponse.json(result, {
    headers: {
      'Cache-Control': 'public, s-maxage=21600, stale-while-revalidate=43200',
    },
  })
}
