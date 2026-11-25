import { forwardRef, useState } from 'react'
import Dropdown from 'react-bootstrap/Dropdown'
import Link from 'next/link'
import { useQuery } from '@apollo/client/react'
import QuoteIcon from '@/svgs/double-quotes-r.svg'
import { NQUOTES } from '@/fragments/items'
import { quoteUrl } from '@/lib/url'

export { canQuote } from '@/lib/item'

// the link form, prefilled to quote an item, with no turf chosen
function quoteFormHref (itemId) {
  return `/post?type=link&url=${encodeURIComponent(quoteUrl(itemId))}`
}

const Toggle = forwardRef(({ children, onClick }, ref) => (
  <a
    href='' ref={ref} className='d-flex align-items-center' aria-label='quote in a new post' title='quote in a new post'
    onClick={e => {
      e.preventDefault()
      onClick(e)
    }}
  >
    {children}
  </a>
))

export function QuoteActions ({ item, open }) {
  const { data } = useQuery(NQUOTES, {
    variables: { id: item.id },
    skip: !open,
    fetchPolicy: 'network-only'
  })
  const nquotes = data?.item?.nquotes
  return (
    <>
      <Dropdown.Item as={Link} href={quoteFormHref(item.id)}>quote in a new post</Dropdown.Item>
      {nquotes > 0
        ? (
          <Dropdown.Item as={Link} href={`/items/${item.id}/quotes`} className='d-flex justify-content-between'>
            see quotes <span className='text-muted ms-3'>{nquotes}</span>
          </Dropdown.Item>)
        : <Dropdown.Item disabled>{nquotes === 0 ? 'no quotes yet' : 'see quotes'}</Dropdown.Item>}
    </>
  )
}

export default function QuoteButton ({ item }) {
  const [open, setOpen] = useState(false)
  return (
    <Dropdown align='end' className='d-flex align-items-center pointer' onToggle={setOpen}>
      <Dropdown.Toggle as={Toggle}>
        <QuoteIcon width={18} height={18} className='mx-2 fill-grey theme' />
      </Dropdown.Toggle>
      <Dropdown.Menu>
        <QuoteActions item={item} open={open} />
      </Dropdown.Menu>
    </Dropdown>
  )
}
