// List of the online payments we accept (short.html, book.html). Change the names here and both pages follow.
// Use: PayList.chips() inside the "pay online" box. The button opens the full list.
(function(){
  var S = function(p){ return '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" style="flex:none">' + p + '</svg>'; };
  var LIST = [
    ['E-wallet', ['GCash', 'Maya', 'GrabPay', 'ShopeePay'], S('<rect x="6" y="2.5" width="12" height="19" rx="2.5"/><path d="M10.5 18.5h3"/>')],
    ['Credit or debit card', ['Visa', 'Mastercard', 'JCB'], S('<rect x="2.5" y="5" width="19" height="14" rx="2.5"/><path d="M2.5 10h19M6 15h4"/>')],
    ['QR payment', ['QR Ph'], S('<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><path d="M14 14h3v3M21 14v7h-4M14 21v-1"/>'), 'Scan with any bank or e-wallet app'],
    ['Online banking', ['BDO', 'BPI', 'RCBC', 'Chinabank'], S('<path d="M3 9.5 12 4l9 5.5zM5 10v8M10 10v8M14 10v8M19 10v8M3 20.5h18"/>')],
    ['Pay later', ['BillEase'], S('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/>')]
  ];
  var chip = function(t){ return '<span style="display:inline-block;border:1px solid var(--line,#ddd);border-radius:7px;padding:3px 9px;font-size:12.5px;font-weight:600;white-space:nowrap">' + t + '</span>'; };
  var open = function(){
    var d = document.createElement('div'); d.className = 'modal';
    d.innerHTML = '<div class="bx" role="dialog" aria-label="Payments we accept"><div style="display:flex;align-items:center;gap:10px"><h3 style="flex:1;margin:0">Payments we accept</h3><button type="button" class="circ" data-x aria-label="Close">✕</button></div>'
      + LIST.map(function(g, i){ return '<div style="display:flex;gap:12px;padding:13px 0;' + (i ? 'border-top:1px solid var(--line,#ddd)' : 'margin-top:6px') + '">' + g[2] + '<div><b style="font-size:14.5px">' + g[0] + '</b>'
          + (g[3] ? '<div class="mut" style="font-size:12.5px">' + g[3] + '</div>' : '') + '<div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:7px">' + g[1].map(chip).join('') + '</div></div></div>'; }).join('')
      + '<div class="mut" style="font-size:12.5px;border-top:1px solid var(--line,#ddd);padding-top:12px">You choose one on the next page, the secure Xendit payment page. We never see your card number.</div></div>';
    d.onclick = function(e){ if (e.target === d || e.target.hasAttribute('data-x')) d.remove(); };
    document.body.appendChild(d);
  };
  document.addEventListener('click', function(e){ if (e.target.closest && e.target.closest('[data-paylist]')) { e.preventDefault(); open(); } });
  window.PayList = { open: open, chips: function(){
    return '<div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:10px">' + ['GCash', 'Maya', 'Visa', 'Mastercard', 'QR Ph'].map(chip).join('') + '</div>'
      + '<button type="button" data-paylist style="margin-top:10px;display:inline-flex;align-items:center;gap:7px;border:1.5px solid currentColor;border-radius:999px;background:none;color:inherit;font-family:inherit;font-size:13px;font-weight:600;padding:8px 15px;cursor:pointer">See all payment options ›</button>'; } };
})();
