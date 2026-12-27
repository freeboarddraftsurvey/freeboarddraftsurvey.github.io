// Contact rule for guest forms (book.html, short.html, checkin.html)
// Email and mobile are required for every guest.
(function(){
  var CR = window.CR = {};
  CR.isPHMobile = function(v){ return /^(\+?63|0)?9\d{9}$/.test(String(v || '').replace(/[\s\-().]/g, '')); };
  CR.isEmail = function(v){ return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(v || '').trim()); };
  CR.isPHNation = function(v){ return /^(🇵🇭\s*)?(filipin|philippin|pinoy)/i.test(String(v || '').trim()); };
  // returns an error text, or '' when OK. Email and mobile are both required for every guest
  // (no email? the front desk can type the staff email). ph = guest is from the Philippines
  CR.check = function(ph, phone, email){
    phone = String(phone || '').trim(); email = String(email || '').trim();
    if (!email) return 'Please type your email. We send your booking details, receipt and door key there.';
    if (!CR.isEmail(email)) return 'Please check your email address.';
    if (!phone) return ph ? 'Please type your mobile number (09XX XXX XXXX). We text your door code there.' : 'Please type your phone or WhatsApp number.';
    return '';
  };
  // ---------- red glow on every box that is empty or wrong ----------
  // CR.need([['f_first', isWrong, 'First name'], …]) → '' when all is fine, else the names of the red boxes.
  // The page jumps to the first red box; a box stops being red as soon as the guest fills it.
  CR.need = function(L){
    if (!document.getElementById('cr_css')) { var s = document.createElement('style'); s.id = 'cr_css';
      s.textContent = '.cr-miss{border-color:#E3121B!important;box-shadow:0 0 0 2px #E3121B,0 0 14px 3px rgba(227,18,27,.45)!important;border-radius:12px;animation:crglow 1s ease-in-out 3}.cr-miss:focus{outline:0!important}@keyframes crglow{50%{box-shadow:0 0 0 3px #E3121B,0 0 24px 9px rgba(227,18,27,.6)}}@media(prefers-reduced-motion:reduce){.cr-miss{animation:none}}';
      document.head.appendChild(s); }
    document.querySelectorAll('.cr-miss').forEach(function(e){ e.classList.remove('cr-miss'); });
    var first = null, names = [];
    L.forEach(function(x){ var e = document.getElementById(x[0]); if (!e || !x[1]) return;
      var box = e.closest('.fl') || (e.type === 'checkbox' ? e.closest('label') : null) || e, off = function(){ box.classList.remove('cr-miss'); };
      box.classList.add('cr-miss'); names.push(x[2]); if (!first) first = e;
      ['input', 'change', 'click'].forEach(function(t){ if (t !== 'click' || !/^(INPUT|SELECT)$/.test(e.tagName)) e.addEventListener(t, off, { once: true }); }); });
    if (first) { first.scrollIntoView({ block: 'center', behavior: 'smooth' }); if (/^(INPUT|SELECT)$/.test(first.tagName) && first.type !== 'checkbox') first.focus({ preventScroll: true }); }
    return names.join(', ');
  };
  // ---------- photo picker that works on old and new phones ----------
  // Shows 2 buttons: "Take a photo" (camera) and "Choose from gallery" (for phones where the camera button does nothing).
  // Reads the photo in 2 ways (old phones fail on one), makes it smaller, gives back a JPEG (done(dataUrl)).
  CR.photo = function(capture, size, done){
    var d = document.createElement('div');
    d.style.cssText = 'position:fixed;left:0;top:0;right:0;bottom:0;background:rgba(0,0,0,.5);z-index:9999;display:flex;align-items:flex-end;justify-content:center';
    var self = capture === 'user';
    d.innerHTML = '<div style="background:#fff;width:100%;max-width:480px;border-radius:20px 20px 0 0;padding:18px 18px 22px;box-sizing:border-box;color:#1d1d1f;font-size:15px;line-height:1.5">'
      + '<b style="font-size:17px">' + (self ? 'Your selfie' : 'Photo of your ID') + '</b>'
      + '<div style="color:#666;font-size:13.5px;margin-top:2px">' + (self ? 'Face the camera, good light, no cap or sunglasses.' : 'Front side with your photo. Lay it flat, fill the screen.') + '</div>'
      + '<button type="button" data-a="cam" style="margin-top:14px;width:100%;padding:15px;border:0;border-radius:12px;background:#D8222A;color:#fff;font-weight:700;font-size:16px">📷 Take a photo</button>'
      + '<button type="button" data-a="gal" style="margin-top:8px;width:100%;padding:14px;border:1px solid #ccc;border-radius:12px;background:#fff;color:#333;font-size:15px">🖼 Choose from gallery</button>'
      + '<div style="color:#888;font-size:12.5px;margin-top:8px">Camera does not open? Take the photo with your camera app first, then tap “Choose from gallery”.</div>'
      + '<button type="button" data-a="x" style="margin-top:6px;width:100%;padding:10px;border:0;background:none;color:#666;font-size:14px">Cancel</button></div>';
    d.onclick = function(e){ var a = e.target.getAttribute && e.target.getAttribute('data-a'); if (e.target === d || a) d.remove(); if (a === 'cam' || a === 'gal') open(a === 'cam'); };
    document.body.appendChild(d);
    function open(cam){
      var inp = document.createElement('input'); inp.type = 'file'; inp.accept = 'image/*'; if (cam) inp.setAttribute('capture', capture);
      inp.style.cssText = 'position:fixed;left:-1000px;top:0;opacity:0';  // old phones need it on the page
      document.body.appendChild(inp);
      inp.onchange = function(){ var f = inp.files && inp.files[0]; inp.parentNode && inp.parentNode.removeChild(inp); if (f) read(f); };
      inp.click();
    }
    function fail(){ alert('This photo could not be opened. Please take a new photo, or choose a normal JPG photo from your gallery.'); }
    function draw(img){
      try {
        var k = Math.min(1, size / Math.max(img.width, img.height)), c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(img.width * k)); c.height = Math.max(1, Math.round(img.height * k));
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        var out = c.toDataURL('image/jpeg', 0.82); if (out.indexOf('data:image/jpeg') !== 0) return fail();
        done(out);
      } catch (e) { fail(); }
    }
    function viaReader(f){  // way 2: read the file as text data (works on most old phones)
      if (!window.FileReader) return fail();
      var r = new FileReader(); r.onload = function(){ var img = new Image(); img.onload = function(){ draw(img); }; img.onerror = fail; img.src = r.result; }; r.onerror = fail; r.readAsDataURL(f);
    }
    function read(f){  // way 1: quick, less memory
      var U = window.URL || window.webkitURL; if (!U || !U.createObjectURL) return viaReader(f);
      var u = U.createObjectURL(f), img = new Image();
      img.onload = function(){ draw(img); U.revokeObjectURL(u); };
      img.onerror = function(){ U.revokeObjectURL(u); viaReader(f); };
      img.src = u;
    }
  };
})();
