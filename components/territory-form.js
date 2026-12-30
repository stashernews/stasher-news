import AccordianItem from './accordian-item'
import { Col, InputGroup, Row, Form as BootstrapForm, Badge } from 'react-bootstrap'
import { Checkbox, CheckboxGroup, Form, Input, SNInput, Range, SubmitButton } from './form'
import FeeButton, { FeeButtonProvider } from './fee-button'
import { gql } from '@apollo/client'
import { useApolloClient, useLazyQuery } from '@apollo/client/react'
import { useCallback, useMemo, useState } from 'react'
import { number } from '@/lib/yup'
import { useRouter } from 'next/router'
import { MAX_TERRITORY_DESC_LENGTH, POST_TYPES, POST_TYPE_LABELS, DEFAULT_POST_TYPES, DOMAIN_BETA_IDS } from '@/lib/constants'
import { territorySchema, filterXmrValidator } from '@/lib/validate'
import { useMe } from './me'
import { useSiteSettings } from './site-settings'
import Info from './info'
import { piconerosToXmrDecimal, piconerosToMXmr, signedXmrToPiconeros, snapToFilterGrid } from '@/lib/format'
import {
  MAX_TURF_PREMIUM_PICONEROS,
  PREMIUM_STEP_PICONEROS,
  effectivePremiumPiconeros,
  lowestPremiumPiconeros,
  maxTurfDiscountPiconeros
} from '@/lib/turfPremium'
import { useField } from 'formik'
import { TURF_DISCOUNT_PERCENT, applyTurfDiscount } from '@/lib/quests'
import { MXmrFieldHint } from './mxmr-hint'
import { SUB } from '@/fragments/subs'
import TerritoryBranding, { useBranding } from './territory-branding'
import Link from 'next/link'
import usePayInMutation from '@/components/payIn/hooks/use-pay-in-mutation'
import { UNARCHIVE_TERRITORY, UPSERT_SUB } from '@/fragments/payIn'
import LinkExternal from '@/svgs/link-external.svg'
import { isAbortError } from '@/lib/error'
import { useShowModal } from './modal'
import TerritoryPendingFeeModal from './territory-pending-fee-modal'
import { CLAIM_TURF_GIFT, TURF_GIFTS } from '@/fragments/turfGift'
import { ME } from '@/fragments/users'
import { giftPeriodWord } from '@/lib/turfGift/copy'

function SatFilterRanges () {
  return (
    <Range
      label={
        <div className='d-flex align-items-center'>posts xmr filter
          <Info>
            <ul>
              <li>minimum net investment (cost + tips + boost - downvotes) for posts to appear in lit/top</li>
            </ul>
          </Info>
        </div>
      }
      name='postsPiconerosFilter'
      min={-0.1}
      max={0.01}
      step={0.0001}
      suffix=' XMR'
      hint={<MXmrFieldHint name='postsPiconerosFilter' />}
    />
  )
}

const snapTurfAdjustmentXmr = val => Number(piconerosToXmrDecimal(signedXmrToPiconeros(val)))

// The fee this turf will charge given the current adjustment, mirroring the
// server's cap and never-free rule. Hidden when the site-wide fee is unknown.
function TurfFeeHint ({ name, feePiconeros, capPiconeros, kind, initialPiconeros, initialXmr }) {
  const [, meta] = useField(name)
  if (!feePiconeros || feePiconeros <= 0n) return null
  if (meta.value == null || meta.value === '') return null
  const numeric = Number(meta.value)
  if (!Number.isFinite(numeric)) return null
  const parsed = initialPiconeros != null && numeric === initialXmr
    ? BigInt(initialPiconeros)
    : signedXmrToPiconeros(meta.value)
  const fee = feePiconeros + effectivePremiumPiconeros(parsed, feePiconeros, capPiconeros, kind)
  return <span className='ms-2'>{kind === 'post' ? 'post' : 'reply'} fee in your turf: {piconerosToMXmr(fee)}</span>
}

// Turf owner premiums and discounts, gated server-side on TURF_OWNER_FEES and
// client-side on me.privates.turfOwnerFees. Kept in form state as XMR decimals
// and converted to BigInt piconeros on submit (inverse of the initial-value
// conversion). Negative values are discounts; the slider floor comes from the
// site-wide fee so a discount can never take the fee to zero.
const TURF_FEE_INPUT_WIDTH = '6rem'

function TurfPremiumRanges ({
  postMin, commentMin, maxXmr, maxPiconeros,
  postFeePiconeros, commentFeePiconeros,
  preserveUntouched,
  initialPostPiconeros, initialPostXmr,
  initialCommentPiconeros, initialCommentXmr
}) {
  return (
    <>
      <Range
        label={
          <div className='d-flex align-items-center'>post premium / discount
            <Info>
              <ul>
                <li>extra XMR added to every posting fee in this turf, paid to your registered wallet on top of the site-wide fee</li>
                <li>a negative value is a discount: it comes out of your share, up to 0.3 mXMR, and never makes posting free</li>
              </ul>
            </Info>
          </div>
        }
        name='postPremiumPiconeros'
        min={postMin}
        max={maxXmr}
        step={0.0001}
        suffix=' XMR'
        inputWidth={TURF_FEE_INPUT_WIDTH}
        preserveUntouched={preserveUntouched}
        snapValue={snapTurfAdjustmentXmr}
        hint={
          <>
            <MXmrFieldHint name='postPremiumPiconeros' />
            <TurfFeeHint
              name='postPremiumPiconeros'
              feePiconeros={postFeePiconeros}
              capPiconeros={maxPiconeros}
              kind='post'
              initialPiconeros={initialPostPiconeros}
              initialXmr={initialPostXmr}
            />
          </>
        }
      />
      <Range
        label={
          <div className='d-flex align-items-center'>comment premium / discount
            <Info>
              <ul>
                <li>extra XMR added to every comment fee in this turf, paid to your registered wallet on top of the site-wide fee</li>
                <li>a negative value is a discount: it comes out of your share, up to 0.2 mXMR, and never makes a reply free</li>
              </ul>
            </Info>
          </div>
        }
        name='commentPremiumPiconeros'
        min={commentMin}
        max={maxXmr}
        step={0.0001}
        suffix=' XMR'
        inputWidth={TURF_FEE_INPUT_WIDTH}
        preserveUntouched={preserveUntouched}
        snapValue={snapTurfAdjustmentXmr}
        hint={
          <>
            <MXmrFieldHint name='commentPremiumPiconeros' />
            <TurfFeeHint
              name='commentPremiumPiconeros'
              feePiconeros={commentFeePiconeros}
              capPiconeros={maxPiconeros}
              kind='comment'
              initialPiconeros={initialCommentPiconeros}
              initialXmr={initialCommentXmr}
            />
          </>
        }
      />
    </>
  )
}

// With `gift`, the form founds a turf from a gift voucher: the billing plan is
// the gift's period, nothing is paid now, and onClaimed runs on success.
export default function TerritoryForm ({ sub, gift, onClaimed }) {
  const router = useRouter()
  const client = useApolloClient()
  const { me } = useMe()
  const siteSettings = useSiteSettings()
  const branding = useBranding()
  const showModal = useShowModal()
  const [upsertSub] = usePayInMutation(UPSERT_SUB)
  const [unarchiveTerritory] = usePayInMutation(UNARCHIVE_TERRITORY)

  // a gift can only start a new turf, so an archived turf's name is taken
  const schema = territorySchema({ client, me, sub, gift })
  // The slider floors: the deepest 0.1 mXMR step strictly below the site-wide
  // fee, bounded by the kind's static discount limit (a discount can never
  // take the fee to zero).
  const postFloorPiconeros = BigInt(me?.privates?.postingFeeFloorPiconeros || 0)
  const commentFloorPiconeros = BigInt(me?.privates?.commentFeePiconeros || 0)
  const toXmr = p => Number(piconerosToXmrDecimal(p))
  const maxPremiumPiconeros = BigInt(siteSettings?.maxTurfPremiumPiconeros ?? MAX_TURF_PREMIUM_PICONEROS)
  const maxSliderPiconeros = (maxPremiumPiconeros / PREMIUM_STEP_PICONEROS) * PREMIUM_STEP_PICONEROS
  const maxPremiumXmr = toXmr(maxSliderPiconeros)
  const postLowest = lowestPremiumPiconeros(postFloorPiconeros, 'post')
  const commentLowest = lowestPremiumPiconeros(commentFloorPiconeros, 'comment')
  const initialPostPiconeros = sub?.postPremiumPiconeros == null ? null : BigInt(sub.postPremiumPiconeros)
  const initialCommentPiconeros = sub?.commentPremiumPiconeros == null ? null : BigInt(sub.commentPremiumPiconeros)
  const initialPostXmr = sub ? toXmr(initialPostPiconeros ?? 0n) : null
  const initialCommentXmr = sub ? toXmr(initialCommentPiconeros ?? 0n) : null
  // the premium/discount fields live in form state as XMR decimals; validate
  // directly against the live admin cap (not filterXmrValidator's 0.01 XMR
  // feed-filter ceiling). Untouched stored values on an existing turf pass
  // through and are omitted on submit so non-price edits never rewrite them.
  const turfAdjustmentXmrValidator = (min, max, lowest, kind, initialVal) => number()
    .typeError('must be a number')
    .nullable()
    .test('turf-adjustment-bounds', 'must be within allowed bounds', function (value) {
      if (value == null) return true
      if (sub && value === initialVal) return true
      if (value < min) {
        return this.createError({
          message: lowest === -maxTurfDiscountPiconeros(kind)
            ? `discount can't exceed ${piconerosToMXmr(maxTurfDiscountPiconeros(kind))}`
            : "a discount can't take the fee to zero"
        })
      }
      if (value > max) {
        return this.createError({ message: `must be at most ${piconerosToXmrDecimal(maxSliderPiconeros)} XMR` })
      }
      return true
    })
  const xmrSchema = schema.shape({
    postsPiconerosFilter: filterXmrValidator,
    postPremiumPiconeros: turfAdjustmentXmrValidator(toXmr(postLowest), maxPremiumXmr, postLowest, 'post', initialPostXmr),
    commentPremiumPiconeros: turfAdjustmentXmrValidator(toXmr(commentLowest), maxPremiumXmr, commentLowest, 'comment', initialCommentXmr)
  })

  const [fetchSub] = useLazyQuery(SUB)
  const [archived, setArchived] = useState(false)
  const onNameChange = useCallback(async (formik, e) => {
    // reviving an archived turf is a paid save: never offer it during edits or for a gift
    if (sub || gift) return
    const name = e.target.value
    try {
      const { data } = await fetchSub({ variables: { sub: name } })
      setArchived(data?.sub?.status === 'STOPPED')
    } catch (err) {
      !isAbortError(err) && console.error(err)
    }
  }, [fetchSub, setArchived, sub, gift])

  const onSubmit = useCallback(
    async ({ ...variables }) => {
      variables.postsPiconerosFilter = variables.postsPiconerosFilter == null
        ? null
        : Number(signedXmrToPiconeros(variables.postsPiconerosFilter))
      // premiums and discounts go to the server as STRING piconeros for the
      // BigInt scalar (never a raw JS BigInt — JSON.stringify of the variables
      // would throw "Do not know how to serialize a BigInt"). When editing an
      // existing turf, omit untouched values so unrelated edits leave stored
      // prices unchanged.
      if (sub && variables.postPremiumPiconeros === initialPostXmr) {
        delete variables.postPremiumPiconeros
      } else {
        variables.postPremiumPiconeros = variables.postPremiumPiconeros == null || variables.postPremiumPiconeros === ''
          ? '0'
          : String(signedXmrToPiconeros(variables.postPremiumPiconeros))
      }
      if (sub && variables.commentPremiumPiconeros === initialCommentXmr) {
        delete variables.commentPremiumPiconeros
      } else {
        variables.commentPremiumPiconeros = variables.commentPremiumPiconeros == null || variables.commentPremiumPiconeros === ''
          ? '0'
          : String(signedXmrToPiconeros(variables.commentPremiumPiconeros))
      }
      if (gift) {
        const { billingType, ...fields } = variables
        await client.mutate({ mutation: CLAIM_TURF_GIFT, variables: { giftId: gift.id, choice: 'NEW_TURF', ...fields }, refetchQueries: [TURF_GIFTS, ME] })
        onClaimed?.(variables.name)
        return
      }

      const { data, error, payError } = archived
        ? await unarchiveTerritory({ variables })
        : await upsertSub({ variables: { oldName: sub?.name, ...variables } })

      if (error) throw error
      if (payError) return

      // modify graphql cache to include new sub
      client.cache.modify({
        fields: {
          subs (existing = [], { readField }) {
            const newSubRef = client.cache.writeFragment({
              data: { __typename: 'Sub', name: variables.name },
              fragment: gql`
                fragment SubSubmitFragment on Sub {
                  name
                }`
            })
            if (existing.some(ref => readField('name', ref) === variables.name)) {
              return existing
            }
            return [...existing, newSubRef]
          }
        }
      })

      // Surface the fee payment before navigating. persistOnNavigate keeps the
      // modal open across the redirect below so the founder can actually pay
      // (navigating would otherwise close it immediately). Every URI-bearing
      // turf save is a billing flow: create/unarchive always charge a fee, a
      // cadence switch sets billingStatus PENDING_FEE, and descriptions cannot
      // carry >10MB media (no upload-fee-only saves).
      const response = data?.upsertSub ?? data?.unarchiveTerritory
      if (response?.id != null && (response?.moneroUri || response?.expectedPiconeros != null)) {
        showModal(onClose => (
          <TerritoryPendingFeeModal
            moneroUri={response.moneroUri}
            subName={variables.name}
            payInId={response.id}
            issuedSubUpdatedAt={response.payerPrivates?.result?.updatedAt}
            onClose={onClose}
          />
        ), { persistOnNavigate: true })
      }
      await router.push(`/~${variables.name}`)
    }, [client, upsertSub, unarchiveTerritory, gift, onClaimed, router, archived, showModal, sub, initialPostXmr, initialCommentXmr]
  )

  const [billing, setBilling] = useState((sub?.billingType || 'MONTHLY').toLowerCase())
  const monthlyFee = BigInt(me?.privates?.territoryMonthlyPiconeros || 0)
  const yearlyFee = BigInt(me?.privates?.territoryYearlyPiconeros || 0)
  const onceFee = BigInt(me?.privates?.territoryOncePiconeros || 0)

  // Receipt line items quote the LIVE PlatformFeeConfig amounts so the button
  // total always matches the QR invoice the payIn engine builds.
  // A held quest-streak discount applies to every term's quote (not just the
  // selected one), so each billing price carries the marker; the fee breakdown
  // carries the exact maths.
  const turfDiscountHeld = !sub && !gift && me?.privates?.turfDiscountHeld

  const lineItems = useMemo(() => {
    if (gift) return {}
    const newType = billing.toUpperCase()
    const isUpgrade = sub && sub.billingType !== newType && (newType === 'YEARLY' || newType === 'ONCE')
    if (sub && !isUpgrade) return {}
    const fee = { monthly: monthlyFee, yearly: yearlyFee, once: onceFee }[billing]
    if (fee <= 0n) return {}
    const items = {
      territory: {
        term: `+ ${piconerosToMXmr(fee)}`,
        label: `${billing} turf fee`,
        op: '+',
        modifier: cost => cost + Number(fee / 1000n)
      }
    }
    // Day-7 quest-streak discount: shown while held; the payIn
    // engine applies the same percentage to the quoted URI (shared helper).
    if (turfDiscountHeld) {
      const discount = fee - applyTurfDiscount(fee)
      items.territoryDiscount = {
        term: `− ${piconerosToMXmr(discount)}`,
        label: `quest streak discount · ${TURF_DISCOUNT_PERCENT}%`,
        op: '-',
        modifier: cost => cost - Number(discount / 1000n)
      }
    }
    return items
  }, [sub, gift, billing, monthlyFee, yearlyFee, onceFee, me?.privates?.turfDiscountHeld])

  // JOB is removal-only legacy: show it only where it already exists (and never
  // on the jobs turf, which must keep it); new turfs never see it
  const postTypeChoices = sub?.postTypes?.includes('JOB') && sub?.name !== 'jobs'
    ? POST_TYPES
    : DEFAULT_POST_TYPES

  return (
    <FeeButtonProvider baseLineItems={lineItems}>
      <Form
        initial={{
          name: sub?.name || '',
          desc: sub?.desc || '',
          // Default xmr filter (-0.1 XMR: only heavily downvoted posts leave lit/top)
          postsPiconerosFilter: sub?.postsPiconerosFilter == null ? -0.1 : snapToFilterGrid(Number(piconerosToXmrDecimal(BigInt(sub.postsPiconerosFilter)))),
          postPremiumPiconeros: sub?.postPremiumPiconeros == null ? 0 : Number(piconerosToXmrDecimal(BigInt(sub.postPremiumPiconeros))),
          commentPremiumPiconeros: sub?.commentPremiumPiconeros == null ? 0 : Number(piconerosToXmrDecimal(BigInt(sub.commentPremiumPiconeros))),
          postTypes: sub?.postTypes || DEFAULT_POST_TYPES,
          billingType: gift?.billingType || sub?.billingType || 'MONTHLY',
          billingAutoRenew: sub?.billingAutoRenew || false,
          nsfw: sub?.nsfw || false
        }}
        schema={xmrSchema}
        onSubmit={onSubmit}
        className='mb-5'
        storageKeyPrefix={sub ? undefined : gift ? 'gift-territory' : 'territory'}
      >
        <Input
          label='name'
          name='name'
          required
          autoFocus
          clear
          maxLength={32}
          prepend={<InputGroup.Text className='text-monospace'>~</InputGroup.Text>}
          onChange={onNameChange}
          warn={archived && (
            <div className='d-flex align-items-center'>this turf is archived
              <Info>
                <ul>
                  <li>This turf got archived because the previous founder did not pay for the upkeep</li>
                  <li>You can proceed but will inherit the old content</li>
                </ul>
              </Info>
            </div>
          )}
        />
        <SNInput
          label='description'
          name='desc'
          lengthOptions={{ maxLength: MAX_TERRITORY_DESC_LENGTH, show: true }}
          required
          minRows={3}
          topLevel
        />
        <CheckboxGroup label='post types' name='postTypes'>
          <Row>
            {postTypeChoices.map(postType => (
              <Col xs={4} sm='auto' key={postType}>
                <Checkbox
                  inline
                  label={POST_TYPE_LABELS[postType]}
                  value={postType}
                  name='postTypes'
                  id={`${POST_TYPE_LABELS[postType]}-checkbox`}
                  groupClassName='ms-1 mb-0'
                />
              </Col>
            ))}
          </Row>
        </CheckboxGroup>
        {gift && <GiftBilling gift={gift} />}
        {!gift && sub?.billingType !== 'ONCE' &&
          <>
            <CheckboxGroup
              label={
                <span className='d-flex align-items-center'>billing
                </span>
              }
              name='billing'
              groupClassName={billing !== 'once' ? 'mb-0' : ''}
            >
              <Checkbox
                type='radio'
                label={<>{piconerosToMXmr(monthlyFee)}/month{turfDiscountHeld && <span className='text-primary ms-1'>−{TURF_DISCOUNT_PERCENT}%</span>}</>}
                value='MONTHLY'
                name='billingType'
                id='monthly-checkbox'
                handleChange={checked => checked && setBilling('monthly')}
                groupClassName='ms-1 mb-0'
              />
              <Checkbox
                type='radio'
                label={<>{piconerosToMXmr(yearlyFee)}/year{turfDiscountHeld && <span className='text-primary ms-1'>−{TURF_DISCOUNT_PERCENT}%</span>}</>}
                value='YEARLY'
                name='billingType'
                id='yearly-checkbox'
                handleChange={checked => checked && setBilling('yearly')}
                groupClassName='ms-1 mb-0'
              />
              <Checkbox
                type='radio'
                label={<>{piconerosToMXmr(onceFee)} once{turfDiscountHeld && <span className='text-primary ms-1'>−{TURF_DISCOUNT_PERCENT}%</span>}</>}
                value='ONCE'
                name='billingType'
                id='once-checkbox'
                handleChange={checked => checked && setBilling('once')}
                groupClassName='ms-1 mb-0'
              />
            </CheckboxGroup>
            {billing !== 'once' &&
              <Checkbox
                label='remind me to renew'
                name='billingAutoRenew'
                groupClassName='ms-1 mt-2'
              />}
          </>}
        {me?.privates?.turfOwnerFees &&
          <>
            <TurfPremiumRanges
              postMin={toXmr(postLowest)}
              commentMin={toXmr(commentLowest)}
              maxXmr={maxPremiumXmr}
              maxPiconeros={maxPremiumPiconeros}
              postFeePiconeros={postFloorPiconeros}
              commentFeePiconeros={commentFloorPiconeros}
              preserveUntouched={Boolean(sub)}
              initialPostPiconeros={initialPostPiconeros}
              initialPostXmr={initialPostXmr}
              initialCommentPiconeros={initialCommentPiconeros}
              initialCommentXmr={initialCommentXmr}
            />
            <BootstrapForm.Text className='text-muted d-block mb-3'>
              posting and reply fees in your turf go 100% to your registered wallet (site-wide fee plus or minus your premium or discount). cross-posts and wallet-less cases still pay the platform.
            </BootstrapForm.Text>
          </>}
        <AccordianItem
          header={<div style={{ fontWeight: 'bold', fontSize: '92%' }}>options</div>}
          body={
            <>
              <SatFilterRanges />
              <BootstrapForm.Label>nsfw</BootstrapForm.Label>
              <Checkbox
                inline
                label={
                  <div className='d-flex align-items-center'>mark as nsfw
                    <Info>
                      <ol>
                        <li>Let stashers know that your turf may contain explicit content</li>
                        <li>Your turf will get a <Badge bg='secondary'>nsfw</Badge> badge</li>
                      </ol>
                    </Info>
                  </div>
          }
                name='nsfw'
                groupClassName='ms-1'
              />
            </>

}
        />
        <div className='mt-3 d-flex justify-content-end'>
          {gift
            ? <SubmitButton variant='secondary'>claim turf</SubmitButton>
            : <FeeButton
                text={sub ? 'save' : 'found it'}
                variant='secondary'
                disabled={sub?.status === 'STOPPED'}
              />}
        </div>
      </Form>
      {DOMAIN_BETA_IDS.includes(Number(me?.id)) &&
        <>
          {sub && !branding && <TerritoryBranding sub={sub} />}
          {sub && branding && <Link className='text-muted w-100' href={`${process.env.NEXT_PUBLIC_URL}/~${sub.name}/edit`}>domain and branding settings on stasher.news <LinkExternal width={16} height={16} /></Link>}
        </>}
    </FeeButtonProvider>
  )
}

// The gift's fixed billing plan, in place of the plan choice.
function GiftBilling ({ gift }) {
  const word = giftPeriodWord(gift.billingType)
  return (
    <div className='mb-3'>
      <BootstrapForm.Label>billing</BootstrapForm.Label>
      <div className='ms-1'>
        {gift.billingType === 'ONCE'
          ? <>lifetime · <Badge bg='success'>free · {gift.campaign.name}</Badge></>
          : <>1 {word} free · then {piconerosToMXmr(BigInt(gift.periodFeePiconeros))}/{word} <Badge bg='success'>{gift.campaign.name}</Badge></>}
      </div>
      {gift.billingType !== 'ONCE' &&
        <Checkbox
          label='remind me to renew'
          name='billingAutoRenew'
          groupClassName='ms-1 mt-2'
        />}
    </div>
  )
}
