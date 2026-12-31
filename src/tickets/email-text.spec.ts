import { htmlToText, withoutQuote } from './email-text';

const OURS = 'no-reply@example.com';

describe('htmlToText', () => {
  it('keeps the text and drops styles, scripts and comments', () =>
    expect(
      htmlToText(
        `<html><head><title>x</title><style>p{color:red}</style></head><body><!-- note --><!--[if mso]><p>old</p><![endif]-->
        <p>Hello <b>there</b> &amp; you&#39;re</p><script>alert(1)</script><div>Two<br>Three &lt;b&gt;</div></body></html>`,
      ),
    ).toBe("Hello there & you're\n\nTwo\nThree <b>"));

  it('stays fast on a hostile email', () => {
    const started = Date.now();
    htmlToText('<style '.repeat(300_000));
    htmlToText('<style>'.repeat(300_000));
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe('withoutQuote', () => {
  it('drops the copy of our email in Gmail, also when its first line is split', () => {
    expect(
      withoutQuote(
        `It works now.\n\nOn Mon, 28 Dec 2026 at 10:00, Acme <${OURS}> wrote:\n\n> Hello\n>\n> Try again`,
        OURS,
      ),
    ).toBe('It works now.');
    expect(
      withoutQuote(
        `Thanks\r\n\r\nOn Mon, 28 Dec 2026 at 10:00, Acme <\r\n${OURS}> wrote:\r\n\r\n> Hello\r\n\r\nAna`,
        OURS,
      ),
    ).toBe('Thanks\n\nAna');
  });

  it('drops the copy of our email in Outlook', () =>
    expect(
      withoutQuote(
        `Yes\n\n________________________________\nFrom: Acme <${OURS}>\nSent: Monday\nTo: Ana\n\nHello`,
        OURS,
      ),
    ).toBe('Yes'));

  it('keeps what someone else wrote, and never returns nothing', () => {
    const other =
      'See this:\n\nOn Mon, Bob <bob@example.com> wrote:\n\n> The order is late';
    expect(withoutQuote(other, OURS)).toBe(other);
    const only = `On Mon, Acme <${OURS}> wrote:\n\n> Hello`;
    expect(withoutQuote(only, OURS)).toBe(only);
    expect(withoutQuote(`I wrote to ${OURS} twice.\nHelp`, OURS)).toBe(
      `I wrote to ${OURS} twice.\nHelp`,
    );
  });
});
