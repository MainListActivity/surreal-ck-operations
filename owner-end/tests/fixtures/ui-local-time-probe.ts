import {clientTimeZone,localDateKey,reportWindowText,timeText} from '../../src/ui/local-time.ts';
import {DailyWindowDisplay} from '../../src/ui/pages/DailyReports.tsx';
import {reportLocalText} from '../../src/ui/local-time.ts';
import {clockText} from '../../src/ui/model.ts';
function textNodes(value:unknown):string[]{
 if(typeof value==='string'||typeof value==='number')return [String(value)];
 if(Array.isArray(value))return value.flatMap(textNodes);
 if(value&&typeof value==='object'&&'props' in value)return textNodes((value as {props:{children?:unknown}}).props.children);
 return [];
}
const instant='2026-12-30T01:02:03.456Z';
console.log(JSON.stringify({
 zone:clientTimeZone(),localTime:timeText(instant),clock:clockText(Date.parse(instant)),date:localDateKey(new Date(instant)),
 inlineProse:reportLocalText('事件：2026-12-30T01:02:03.456123Z，另记 2026-12-30T10:02:03+09:00。'),
 spring:reportWindowText('2026-03-07T12:00:00.123Z','2026-03-08T12:00:00.123Z',24),
 fall:reportWindowText('2026-10-31T12:00:00.000Z','2026-11-01T12:00:00.000Z',24),
 visible:textNodes(DailyWindowDisplay({row:{generatedAt:'2026-12-30T01:02:03Z',windowStart:'2026-12-29T01:02:03Z',windowEnd:'2026-12-30T01:02:03Z',windowHours:24}})).join(''),
 legacy:textNodes(DailyWindowDisplay({row:{}})).join('')
}));
