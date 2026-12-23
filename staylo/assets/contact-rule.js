// Contact rule for guest forms (book.html, short.html, checkin.html)
// Philippines: Philippine mobile required, email optional (no email = SMS only, after a warning).
// Other country: email required (we cannot text foreign numbers).
(function(){
  var CR = window.CR = {};
  CR.isPHMobile = function(v){ return /^(\+?63|0)?9\d{9}$/.test(String(v || '').replace(/[\s\-().]/g, '')); };
  CR.isEmail = function(v){ return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(v || '').trim()); };
  CR.isPHNation = function(v){ return /^(🇵🇭\s*)?(filipin|philippin|pinoy)/i.test(String(v || '').trim()); };
  // returns an error text, or '' when OK. ph = guest is from the Philippines
  CR.check = function(ph, phone, email){
    phone = String(phone || '').trim(); email = String(email || '').trim();
    if (ph) {
      if (!phone) return 'Please type your mobile number. We text your booking and door code there.';
      if (!CR.isPHMobile(phone)) return 'Please type a Philippine mobile number (09XX XXX XXXX). We text your door code there. Not from the Philippines? Choose "Other country".';
      if (email && !CR.isEmail(email)) return 'Please check your email address, or leave it empty.';
      return '';
    }
    if (!email) return 'Please type your email. Guests from other countries get the booking details and door code by email only (we cannot text foreign numbers).';
    if (!CR.isEmail(email)) return 'Please check your email address.';
    if (!phone) return 'Please type your phone or WhatsApp number.';
    return '';
  };
  // pop-up when a Filipino guest leaves the email empty. onGo() = continue without email, onAdd() = go back to the email box
  CR.askNoEmail = function(onGo, onAdd){
    var d = document.createElement('div');
    d.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:9999;display:flex;align-items:flex-end;justify-content:center;font-family:inherit';
    d.innerHTML = '<div style="background:#fff;width:100%;max-width:480px;border-radius:20px 20px 0 0;padding:20px 18px 22px;box-sizing:border-box;color:#1d1d1f;font-size:15px;line-height:1.5">'
      + '<div style="font-size:30px">✉️</div><b style="font-size:18px">No email?</b>'
      + '<div style="margin-top:8px">You can still book. But <b>without an email you will NOT get</b>:</div>'
      + '<div style="margin:6px 0 0 4px">• booking details and receipt<br>• door key email and guest key app link<br>• self check-in link and other information</div>'
      + '<div style="margin-top:10px;background:#EAF6EE;border-radius:12px;padding:10px 12px;color:#1A6B3C">📱 You <b>will</b> get <b>one SMS</b>: booking confirmed + your <b>door code (PIN)</b>. Keep your phone on.</div>'
      + '<button type="button" data-a="add" style="margin-top:14px;width:100%;padding:14px;border:0;border-radius:12px;background:#D8222A;color:#fff;font-weight:700;font-size:15px">Add my email</button>'
      + '<button type="button" data-a="go" style="margin-top:8px;width:100%;padding:13px;border:1px solid #ccc;border-radius:12px;background:#fff;color:#333;font-size:15px">Continue without email</button></div>';
    d.onclick = function(e){ var a = e.target.getAttribute && e.target.getAttribute('data-a'); if (e.target === d || a) d.remove(); if (a === 'go') onGo(); else if (a === 'add' && onAdd) onAdd(); };
    document.body.appendChild(d);
  };
})();
