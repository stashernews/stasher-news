import { useQuery } from '@apollo/client/react'
import Button from 'react-bootstrap/Button'
import { SITE_SETTINGS } from '@/fragments/siteSettings'
import PageLoading from './page-loading'

export default function PaymentAmountSettings ({ children }) {
  const { data, loading, error, refetch } = useQuery(SITE_SETTINGS, { fetchPolicy: 'network-only' })
  if (loading) return <PageLoading />
  if (error || !data?.siteSettings) {
    return (
      <div role='alert'>
        Could not load payment settings.{' '}
        <Button size='sm' variant='link' onClick={() => refetch().catch(() => {})}>Try again</Button>
      </div>
    )
  }
  return children(data.siteSettings)
}
