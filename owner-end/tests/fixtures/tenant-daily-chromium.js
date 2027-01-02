/** Drives the built owner front end through loopback synthetic HTTP. All timezones
 * are set in Chromium itself; no system timezone, real credentials or traffic. */
export async function checkTenantDailyBrowser({expect,wd,sid,script,nav,origin,untilText,taskId,projected}) {
  for(const [zone,at,updated,generated] of [
    ['America/Denver','2027-01-03 00:15:20 UTC-07:00','2027-01-03 01:11:12','2027-01-03 01:00'],
    ['Asia/Tokyo','2027-01-03 16:15:20 UTC+09:00','2027-01-03 17:11:12','2027-01-03 17:00'],
  ]) {
    await wd('POST',sid+'/goog/cdp/execute',{cmd:'Emulation.setTimezoneOverride',params:{timezoneId:zone}});
    await nav(origin+'/#daily-reports');await untilText('合成全公司日报');
    expect(await script('return document.body.innerText')).toContain(zone);
    expect(await script('return document.querySelector(".dr-card:last-child").innerText')).toContain(updated);
    await script('document.querySelector(".dr-card a[href*=tenant-day]").click()');
    await untilText('第二项目正文');const body=await script('return document.querySelector(".dr-body .ct-report").textContent');
    expect(body).toContain(at);expect(body).toContain('<b data-report-probe>原样文字</b>');
    expect(await script('return document.querySelector(".dr-body [data-report-probe]")!==null')).toBe(false);
    expect(await script('return document.querySelector(".dr-body code").innerText')).toBe('2027-01-03T07:15:20Z');
    expect(await script('return document.querySelector(".dr-body a").getAttribute("href")')).toBe('https://example.invalid/2027-01-03T07:15:20Z');
    const summary=await script('return document.querySelector(".dr-summary").innerText');
    expect(summary).toContain(zone);expect(summary).toContain(generated);expect(summary).toContain(updated);
    expect(await script('return document.querySelector(".dr-project-group time").textContent')).toBe(at);
    expect(await script('return document.querySelector(".dr-scope > .dr-stats .dr-stat-owner_cancel b").textContent')).toBe('1');
    expect(await script('return document.querySelector(".dr-state-snapshot .dr-state-cancelled b").textContent')).toBe('1');
    await script('const s=document.querySelector(".dr-scope select");s.value="fixture";s.dispatchEvent(new Event("change",{bubbles:true}))');await untilText('日报正文 · fixture');
    expect(await script('return document.querySelector(".dr-body").innerText')).not.toContain('第二项目正文');
    expect(await script('return document.querySelector(".dr-scope > .dr-stats .dr-stat-owner_cancel b").textContent')).toBe('0');
    expect(await script('return document.querySelector(".dr-state-snapshot .dr-state-awaiting_reply b").textContent')).toBe('0');
    expect(await script('return document.querySelectorAll(".dr-task-links a").length')).toBe(1);
    await script('document.querySelector(".dr-task-links a").click()');await untilText(taskId);
    expect(await script('return location.hash')).toBe('#coordination-tasks/'+taskId);
    expect(await script('return window.__cspViolations')).toEqual([]);
  }
  await nav(origin+'/#daily-reports');await untilText('合成全公司日报');
  await script('document.querySelector(".dr-page button.primary").click()');await untilText('不写空报');
  expect(projected.filter(([cmd])=>cmd==='mcp.daily_report.request').map(([,args])=>Object.keys(args))).toEqual([['requestKey']]);
  console.info('tenant-daily synthetic Chromium | 2 timezones | index/window/body/task | project isolation + deep link | quiet manual request');
}
