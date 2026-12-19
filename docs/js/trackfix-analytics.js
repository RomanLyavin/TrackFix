(function () {
  var counterId = 115212076;

  function reachGoal(name) {
    try {
      if (typeof window.ym === 'function') {
        window.ym(counterId, 'reachGoal', name);
      }
    } catch (error) {
      // Analytics must never break the app.
    }
  }

  document.addEventListener('click', function (event) {
    var target = event.target;
    if (!target || typeof target.closest !== 'function') return;
    var link = target.closest('a[href]');
    if (link) {
      var href = link.getAttribute('href') || '';
      if (href.indexOf('github.com/RomanLyavin/TrackFix/releases/latest') !== -1) {
        reachGoal('apk_click');
      } else if (href.indexOf('android.html') !== -1) {
        reachGoal('android_click');
      }
    }
    if (target.closest('#fix-run')) reachGoal('fix_start');
    if (target.closest('#merge-run')) reachGoal('merge_start');
    if (target.closest('#fix-download')) reachGoal('fix_download');
  });

  document.addEventListener('change', function (event) {
    var target = event.target;
    if (target && target.id === 'snap-to-roads' && target.checked) {
      reachGoal('osm_enable');
    }
  });
})();
