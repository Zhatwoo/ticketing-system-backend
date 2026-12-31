import {
  addBusinessMinutes,
  businessMinutesBetween,
  instant,
  localDate,
} from './business-time';

const manila = {
  timezone: 'Asia/Manila',
  hours: [0, 1, 2, 3, 4, 5, 6].map((day) => ({
    day,
    isOpen: day > 0 && day < 6,
    opensAt: '09:00',
    closesAt: '18:00',
  })),
  holidays: new Set(['2026-12-25']),
};
const at = (date: string, time: string) => instant('Asia/Manila', date, time);

describe('business time', () => {
  it('stays inside the day when it fits', () => {
    expect(addBusinessMinutes(manila, at('2026-12-21', '10:00'), 60)).toBe(
      at('2026-12-21', '11:00'),
    );
  });

  it('skips the night, the weekend and a holiday', () => {
    // Thursday 17:00 plus 2 hours: 1 hour left today, then Friday is Christmas, then the weekend.
    expect(addBusinessMinutes(manila, at('2026-12-24', '17:00'), 120)).toBe(
      at('2026-12-28', '10:00'),
    );
  });

  it('starts counting at opening time', () => {
    expect(addBusinessMinutes(manila, at('2026-12-26', '23:00'), 30)).toBe(
      at('2026-12-28', '09:30'),
    );
  });

  it('measures the same time it adds', () => {
    const start = at('2026-12-23', '15:00');
    expect(
      businessMinutesBetween(
        manila,
        start,
        addBusinessMinutes(manila, start, 1620),
      ),
    ).toBe(1620);
  });

  it('keeps opening hours on the wall clock when daylight saving starts', () => {
    // New York moves its clocks on Sunday 2026-03-08.
    const newYork = { ...manila, timezone: 'America/New_York' };
    expect(
      addBusinessMinutes(
        newYork,
        instant('America/New_York', '2026-03-06', '17:00'),
        120,
      ),
    ).toBe(instant('America/New_York', '2026-03-09', '10:00'));
  });

  it('counts every hour for a company with no open day', () => {
    const closed = {
      ...manila,
      hours: manila.hours.map((h) => ({ ...h, isOpen: false })),
    };
    expect(addBusinessMinutes(closed, 1000, 10)).toBe(1600);
  });

  it('uses the company date, not the UTC date', () => {
    expect(localDate('Asia/Manila', Date.UTC(2026, 11, 30, 17) / 1000)).toBe(
      '2026-12-31',
    );
  });
});
