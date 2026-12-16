/* Van Doorn Schreuder: koppeling met Supabase (login + database) */
(function () {
  'use strict';
  var SB_URL = 'https://xqgfizljsitgqtwauznv.supabase.co';
  var SB_KEY = 'sb_publishable_7kYu1D9bf2N-YwX4nMXe5A_fjEajDKC';
  var SITE = location.protocol + '//' + location.host;
  var T = 'docs';

  /* 1. Links uit e-mails (uitnodiging, wachtwoord vergeten) komen met tokens in de #.
        Die halen we eruit voordat de site zijn eigen #-pagina's leest. */
  var AUTH = null;
  (function () {
    var h = location.hash || '';
    if (/access_token=|error_description=|error_code=/.test(h)) {
      var p = new URLSearchParams(h.slice(1));
      AUTH = { at: p.get('access_token'), rt: p.get('refresh_token'), type: p.get('type'), err: p.get('error_description') };
      history.replaceState(null, '', location.pathname + location.search + '#inloggen');
    }
  })();

  var SB = null;
  var ready = new Promise(function (res) {
    var s = document.createElement('script');
    s.src = '/js/supabase.js';
    s.onload = function () {
      try {
        SB = window.supabase.createClient(SB_URL, SB_KEY, {
          auth: { flowType: 'implicit', detectSessionInUrl: false, persistSession: true, autoRefreshToken: true, storageKey: 'vds-auth' }
        });
      } catch (e) { SB = null; res(); return; }
      if (AUTH && AUTH.at) {
        SB.auth.setSession({ access_token: AUTH.at, refresh_token: AUTH.rt }).then(function (r) {
          if (!r.error) VDS.zetWachtwoord = true; else VDS.linkFout = 'Deze link is verlopen of al gebruikt.';
          res();
        }, function () { VDS.linkFout = 'Deze link is verlopen of al gebruikt.'; res(); });
      } else {
        if (AUTH && AUTH.err) VDS.linkFout = 'Deze link is verlopen of al gebruikt. Vraag een nieuwe aan.';
        res();
      }
    };
    s.onerror = function () { res(); };
    document.head.appendChild(s);
  });

  /* 2. Rol van de ingelogde gebruiker */
  var rolP = null;
  function rol() {
    if (!rolP) rolP = (async function () {
      if (!SB) return null;
      var se = (await SB.auth.getSession()).data.session;
      if (!se) return null;
      var r = await SB.rpc('mijn_rol');
      return r.error ? null : (r.data || null);
    })();
    return rolP;
  }

  /* 3. Documenten (zelfde manier van werken als het oude portaal) */
  var clean = function (d) { return JSON.parse(JSON.stringify(d === undefined ? {} : d)); };
  var nid = function () { return (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2) + Date.now()).replace(/-/g, '').slice(0, 20); };
  var snapC = function (rows) {
    var docs = rows.map(function (r) { return { id: r.id, exists: true, data: function () { return r.data; } }; });
    return { docs: docs, size: docs.length, empty: !docs.length, metadata: { fromCache: false }, forEach: function (f) { docs.forEach(f); } };
  };
  var snapD = function (id, r) { return { id: id, exists: !!r, data: function () { return r ? r.data : undefined; } }; };

  var watchers = {}, chans = {}, timers = {};
  function fire(c) {
    clearTimeout(timers[c]);
    timers[c] = setTimeout(function () { (watchers[c] || []).slice().forEach(function (f) { f(); }); }, 120);
  }
  function watch(c, fn) {
    (watchers[c] = watchers[c] || []).push(fn);
    fn();
    if (SB && !chans[c]) {
      chans[c] = SB.channel('docs-' + c)
        .on('postgres_changes', { event: '*', schema: 'public', table: T, filter: 'collection=eq.' + c }, function () { fire(c); })
        .subscribe();
    }
    return function () { watchers[c] = (watchers[c] || []).filter(function (x) { return x !== fn; }); };
  }

  function docRef(c, id) {
    var ref = {
      id: id, path: c + '/' + id,
      get: async function () {
        var r = await SB.from(T).select('data').eq('collection', c).eq('id', id).maybeSingle();
        if (r.error) throw r.error;
        return snapD(id, r.data);
      },
      set: async function (d) {
        var row = { collection: c, id: id, data: clean(d) };
        var r = (await rol()) ? await SB.from(T).upsert(row) : await SB.from(T).insert(row);
        if (r.error) throw r.error;
        fire(c);
      },
      update: async function (p) {
        var r = await SB.rpc('doc_update', { c: c, i: id, patch: clean(p) });
        if (r.error) throw r.error;
        fire(c);
      },
      delete: async function () {
        var r = await SB.from(T).delete().eq('collection', c).eq('id', id);
        if (r.error) throw r.error;
        fire(c);
      },
      onSnapshot: function (cb, err) {
        return watch(c, function () { ref.get().then(cb, function (e) { if (err) err(e); }); });
      }
    };
    return ref;
  }
  function colRef(c) {
    var ref = {
      doc: function (id) { return docRef(c, id || nid()); },
      add: async function (d) { var x = docRef(c, nid()); await x.set(d); return x; },
      get: async function () {
        var r = await SB.from(T).select('id,data').eq('collection', c).order('created_at');
        if (r.error) throw r.error;
        return snapC(r.data || []);
      },
      onSnapshot: function (cb, err) {
        return watch(c, function () { ref.get().then(cb, function (e) { if (err) err(e); }); });
      }
    };
    return ref;
  }
  var DB = {
    collection: function (c) { return colRef(c); },
    doc: function (p) { var i = p.indexOf('/'); return docRef(p.slice(0, i), p.slice(i + 1)); }
  };

  var USER = {
    canEdit: async function () { return !!(await rol()); },
    can: async function () { return true; }
  };

  var ASSETS = {
    upload: async function (blob) {
      if (!(await rol())) throw new Error('Niet ingelogd');
      var name = 'upload/' + nid() + '.jpg';
      var r = await SB.storage.from('fotos').upload(name, blob, { contentType: blob.type || 'image/jpeg', upsert: false });
      if (r.error) throw r.error;
      var url = SB.storage.from('fotos').getPublicUrl(name).data.publicUrl;
      return { id: name, url: url };
    }
  };

  var DOWNLOADS = {
    save: async function (o) {
      var b = new Blob([o.data], { type: /\.csv$/i.test(o.filename) ? 'text/csv;charset=utf-8' : 'text/plain;charset=utf-8' });
      var a = document.createElement('a');
      a.href = URL.createObjectURL(b); a.download = o.filename || 'export.txt';
      document.body.appendChild(a); a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    }
  };

  window.claude = {
    use: async function (k) {
      await ready;
      if (!SB) return null;
      if (k === 'db') return DB;
      if (k === 'user') return USER;
      if (k === 'assets') return ASSETS;
      if (k === 'downloads') return DOWNLOADS;
      return null;
    }
  };

  /* 4. Inloggen, uitloggen, wachtwoord */
  var VDS = window.VDS = {
    zetWachtwoord: false, linkFout: '',
    ready: ready, rol: rol,
    sb: function () { return SB; },
    sessie: async function () { await ready; return SB ? (await SB.auth.getSession()).data.session : null; },
    login: async function (email, pw) {
      await ready;
      var r = await SB.auth.signInWithPassword({ email: String(email).trim().toLowerCase(), password: pw });
      if (r.error) throw r.error;
    },
    uitloggen: async function () {
      await ready; if (SB) await SB.auth.signOut();
      location.href = '/#home'; location.reload();
    },
    vergeten: async function (email) {
      await ready;
      var r = await SB.auth.resetPasswordForEmail(String(email).trim().toLowerCase(), { redirectTo: SITE + '/' });
      if (r.error) throw r.error;
    },
    nieuwWachtwoord: async function (pw) {
      await ready;
      var r = await SB.auth.updateUser({ password: pw });
      if (r.error) throw r.error;
    },
    /* beheerder: medewerkers */
    medewerkers: async function () {
      var r = await SB.from('medewerkers').select('*').order('created_at');
      if (r.error) throw r.error; return r.data || [];
    },
    medewerkerOpslaan: async function (m) {
      var r = await SB.from('medewerkers').upsert({ email: String(m.email).trim().toLowerCase(), naam: m.naam || '', rol: m.rol, actief: m.actief !== false });
      if (r.error) throw r.error;
    },
    uitnodigen: async function (email) {
      email = String(email).trim().toLowerCase();
      var r = await SB.auth.signInWithOtp({ email: email, options: { shouldCreateUser: true, emailRedirectTo: SITE + '/' } });
      if (r.error) throw r.error;
      await SB.from('medewerkers').update({ uitgenodigd_op: new Date().toISOString() }).eq('email', email);
    },
    foutTekst: function (e) {
      var m = (e && (e.message || e.error_description)) || '';
      if (/Invalid login credentials/i.test(m)) return 'E-mailadres of wachtwoord klopt niet.';
      if (/Email not confirmed/i.test(m)) return 'Je account is nog niet bevestigd. Open eerst de link uit je uitnodigingsmail.';
      if (/rate limit|too many|security purposes/i.test(m)) return 'Er zijn net te veel mails verstuurd. Probeer het over een uur opnieuw.';
      if (/Password should be at least|weak/i.test(m)) return 'Kies een wachtwoord van minimaal 8 tekens.';
      if (/same.*password|different from the old/i.test(m)) return 'Kies een ander wachtwoord dan je vorige.';
      return m ? 'Dat lukte niet: ' + m : 'Dat lukte niet. Probeer het nog eens.';
    }
  };
})();
