import prisma from '@/api/models'
import { getSitemapXml } from '@/lib/sitemap'

export default function SitemapXml () {
  return null
}

export async function getServerSideProps ({ res }) {
  const xml = await getSitemapXml({ models: prisma })

  res.setHeader('Content-Type', 'application/xml; charset=utf-8')
  res.setHeader('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400')
  res.end(xml)

  return { props: {} } // to avoid server side warnings
}
