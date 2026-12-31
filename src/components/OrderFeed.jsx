import React, { useMemo } from 'react';

// Static memoized formatter: avoids garbage collection overhead on high-frequency mobile renders
const inrFormatter = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  maximumFractionDigits: 0
});

export const OrderFeed = React.memo(function OrderFeed({
  orders = [],
  onClaimOrder,
  isClaimingId = null,
  settings = {},
  token = null,
  isExpired = false,
  isPolling = true
}) {
  const formatTime = (ts) => {
    if (!ts) return '--:--:--';
    const d = new Date(ts);
    if (isNaN(d.getTime())) return '--:--:--';
    return d.toLocaleTimeString([], { hour12: false }) + '.' + String(d.getMilliseconds()).padStart(3, '0');
  };

  const formatAmount = (order) => {
    const raw = Number(order?.fiatAmount || order?.buyAmount || order?.amount || 0);
    return inrFormatter.format(raw);
  };

  const getMethodName = (payMethod) => {
    if (!payMethod) return 'IMPS';
    if (typeof payMethod === 'string') return payMethod.replace('DICTIONARY_PAY_METHOD_', '');
    if (payMethod.name) return payMethod.name.replace('DICTIONARY_PAY_METHOD_', '');
    return 'IMPS';
  };

  const minAmt = Number(settings?.minAmount || 0);
  const maxAmt = Number(settings?.maxAmount || 0);

  const matchingCount = useMemo(() => {
    return orders.filter((o) => {
      const rawAmt = Number(o.fiatAmount || o.buyAmount || o.amount || 0);
      return (minAmt <= 0 || rawAmt >= minAmt) && (maxAmt <= 0 || rawAmt <= maxAmt);
    }).length;
  }, [orders, minAmt, maxAmt]);

  const sortedOrders = useMemo(() => {
    return [...orders].sort((a, b) => {
      // Keep PROCESSING orders at the very top so trader sees confirmed claims immediately
      if (a.status === 'PROCESSING' && b.status !== 'PROCESSING') return -1;
      if (b.status === 'PROCESSING' && a.status !== 'PROCESSING') return 1;
      // Then sort by timestamp descending
      const timeA = new Date(a.created || a.createdAt || 0).getTime();
      const timeB = new Date(b.created || b.createdAt || 0).getTime();
      return timeB - timeA;
    }).slice(0, 30); // ⚡ Cap viewport cards to 30 to eliminate mobile WebView scrolling lag
  }, [orders]);

  return (
    <div className="glass-panel feed-panel" style={{ borderRadius: '12px', padding: '12px' }}>
      <div className="panel-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
        <div>
          <span style={{ fontWeight: 700, fontSize: '0.85rem' }}>Live Orders ({orders.length})</span>
          <span style={{ fontSize: '0.65rem', color: 'var(--text-dim)', textTransform: 'none', marginLeft: '8px' }}>
            Filter: ₹{minAmt.toLocaleString('en-IN')} – {maxAmt > 0 ? `₹${maxAmt.toLocaleString('en-IN')}` : 'Unlimited'}
          </span>
        </div>
        <span style={{
          fontSize: '0.62rem',
          fontFamily: 'var(--font-mono)',
          padding: '2px 8px',
          borderRadius: '4px',
          background: matchingCount > 0 ? 'rgba(16, 185, 129, 0.15)' : 'rgba(255, 255, 255, 0.05)',
          color: matchingCount > 0 ? 'var(--accent-emerald)' : 'var(--text-dim)',
          fontWeight: 700,
          border: `1px solid ${matchingCount > 0 ? 'rgba(16, 185, 129, 0.3)' : 'rgba(255, 255, 255, 0.08)'}`
        }}>
          {matchingCount} in target
        </span>
      </div>

      {/* Pure Mobile Card Layout */}
      <div className="mobile-order-cards">
        {orders.length === 0 ? (
          <div style={{ padding: '28px 14px', textAlign: 'center', background: 'rgba(15, 23, 42, 0.5)', borderRadius: '12px', border: '1px dashed rgba(255, 255, 255, 0.08)' }}>
            <div style={{ fontSize: '1.6rem', marginBottom: '6px' }}>⚡</div>
            <div style={{ color: 'var(--accent-cyan)', fontWeight: 700, fontSize: '0.85rem' }}>
              {isPolling ? 'WIRE PUSH STREAM ACTIVE (0-RTT)' : 'WIRE ENGINE STANDBY'}
            </div>
            <div style={{ color: 'var(--text-dim)', fontSize: '0.72rem', marginTop: '4px', lineHeight: 1.4 }}>
              Listening on exchange WebSockets. Payout orders will appear instantly as they hit the wire.
            </div>
          </div>
        ) : (
          sortedOrders.map((order) => {
            const id = order.id || order._id || order.orderId;
            const status = (order.status || 'NEW').toUpperCase();
            const requisites = order.requisites || {};
            const isClaiming = isClaimingId === id;
            const rawAmt = Number(order.fiatAmount || order.buyAmount || order.amount || 0);
            const isAutoTarget = (minAmt <= 0 || rawAmt >= minAmt) && (maxAmt <= 0 || rawAmt <= maxAmt);

            return (
              <div key={id} className={`mobile-order-card ${status === 'PROCESSING' ? 'processing' : ''}`}>
                <div className="card-top-row">
                  <div>
                    <div className="card-amount">{formatAmount(order)}</div>
                    <div style={{ fontSize: '0.64rem', color: 'var(--text-dim)', marginTop: '2px', fontFamily: 'var(--font-mono)' }}>
                      #{String(id).slice(0, 10)} • {formatTime(order.created || order.createdAt)}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: '4px', alignItems: 'center' }}>
                    {isAutoTarget && (
                      <span className="status-badge" style={{ background: 'rgba(6, 182, 212, 0.2)', color: 'var(--accent-cyan)', border: '1px solid rgba(6, 182, 212, 0.4)', fontSize: '0.6rem' }}>
                        TARGET
                      </span>
                    )}
                    <span className="card-method-badge">{getMethodName(order.payMethod)}</span>
                    <span className={`status-badge ${status === 'NEW' ? 'status-new' : status === 'TAKEN' ? 'status-taken' : 'status-processing'}`}>
                      {status}
                    </span>
                  </div>
                </div>

                <div className="card-meta-row">
                  <div>👤 {requisites.name || 'Anonymous Trader'}</div>
                  <div style={{ color: 'var(--accent-cyan)' }}>{requisites.accountNumber || requisites.account || '--'}</div>
                </div>

                <button
                  type="button"
                  className="card-claim-btn"
                  disabled={isClaiming || status !== 'NEW' || !token || isExpired}
                  onClick={() => onClaimOrder(order)}
                  style={status === 'PROCESSING' ? { background: '#10b981', opacity: 0.85 } : status === 'TAKEN' ? { opacity: 0.4, background: 'rgba(239, 68, 68, 0.2)', color: 'var(--accent-rose)' } : {}}
                >
                  {isClaiming ? '⚡ CLAIMING WIRE...' : status === 'PROCESSING' ? '✓ CLAIMED & PROCESSING' : status === 'TAKEN' ? 'TAKEN BY COMPETITOR' : '⚡ INSTANT CLAIM'}
                </button>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
});
