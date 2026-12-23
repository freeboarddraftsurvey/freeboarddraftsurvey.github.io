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
