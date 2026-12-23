// Photo checks for guest check-in (checkin.html, short.html)
// Selfie: must show a real human face, close to the camera.
// ID: must show the front of an ID card with its photo (a face), not a plain paper, not a selfie.
// Uses Google MediaPipe face detection, run on the guest's phone (the photo is not sent anywhere for this).
// If the checker cannot load (old phone, slow internet), the photo is accepted and the front desk checks it.
(function(){
  var VER = '0.10.14', BASE = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@' + VER;
  var MODEL = 'https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite';
  var P = null;
  function load(){
    if (P) return P;
    if (!window.WebAssembly) return Promise.reject(new Error('old phone'));  // too old for the checker: front desk checks the photo
    P = Promise.race([
      (async function(){ var m = await import(BASE + '/vision_bundle.mjs'); var fs = await m.FilesetResolver.forVisionTasks(BASE + '/wasm');
        return m.FaceDetector.createFromOptions(fs, { baseOptions: { modelAssetPath: MODEL, delegate: 'CPU' }, runningMode: 'IMAGE', minDetectionConfidence: 0.5 }); })(),
      new Promise(function(_, no){ setTimeout(function(){ no(new Error('timeout')); }, 15000); })
    ]);
    P.catch(function(){ P = null; });
    return P;
  }
  function img(src){ return new Promise(function(ok, no){ var i = new Image(); i.onload = function(){ ok(i); }; i.onerror = no; i.src = src; }); }
  // faces in a picture or part of it: [{w: face width / picture width, s: score}]
  function faces(det, el, W){ var r = det.detect(el); return (r.detections || []).map(function(d){ return { w: d.boundingBox.width / W, s: (d.categories && d.categories[0] ? d.categories[0].score : 0) }; }).filter(function(f){ return f.s >= 0.6; }); }
  function crop(i, x, y, w, h){ var c = document.createElement('canvas'); c.width = Math.round(w); c.height = Math.round(h); c.getContext('2d').drawImage(i, x, y, w, h, 0, 0, c.width, c.height); return c; }
  var VC = window.VisionCheck = {};
  VC.preload = function(){ load().catch(function(){}); };
  // result: {ok:true} | {ok:false, msg} | {ok:true, unchecked:true}
  VC.selfie = async function(dataUrl){
    var det; try { det = await load(); } catch (e) { return { ok: true, unchecked: true }; }
    try {
      var i = await img(dataUrl), F = faces(det, i, i.width);
      if (!F.length) return { ok: false, msg: 'We could not see a face. Please take a real selfie: face the camera, good light, no mask, cap or sunglasses.' };
      var big = Math.max.apply(null, F.map(function(f){ return f.w; }));
      if (big < 0.18) return { ok: false, msg: 'Your face is too small. Please hold the phone closer, your face should fill the circle.' };
      return { ok: true };
    } catch (e) { return { ok: true, unchecked: true }; }
  };
  VC.idCard = async function(dataUrl){
    var det; try { det = await load(); } catch (e) { return { ok: true, unchecked: true }; }
    try {
      var i = await img(dataUrl), W = i.width, H = i.height, F = faces(det, i, W);
      var big = F.length ? Math.max.apply(null, F.map(function(f){ return f.w; })) : 0;
      if (big > 0.42) return { ok: false, msg: 'This looks like a selfie. Please take a photo of your ID card (front side, with your photo).' };
      if (big >= 0.04) return { ok: true };
      // the ID photo can be small: look again in each corner of the picture
      for (var y = 0; y < 2; y++) for (var x = 0; x < 2; x++) {
        var cw = W * 0.6, ch = H * 0.6, part = crop(i, x * (W - cw), y * (H - ch), cw, ch);
        if (faces(det, part, W).length) return { ok: true };
      }
      return { ok: false, msg: 'We could not find an ID card with your photo. Please take the FRONT side of a valid ID (with your photo), lay it flat, fill the frame, good light. Paper or other things are not accepted.' };
    } catch (e) { return { ok: true, unchecked: true }; }
  };
})();
