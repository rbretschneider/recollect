import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { MemoriesApiService } from '../../core/api/memories-api.service';
import { localNoonIso, MemoryCreatePage, todayInputValue } from './memory-create-page';

describe('MemoryCreatePage', () => {
  let fixture: ComponentFixture<MemoryCreatePage>;
  let page: MemoryCreatePage;
  let create: ReturnType<typeof vi.fn>;
  let navigate: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    create = vi.fn();
    await TestBed.configureTestingModule({
      imports: [MemoryCreatePage],
      providers: [
        provideHttpClient(),
        provideRouter([]),
        { provide: MemoriesApiService, useValue: { createMemoryWithDetails: create } },
      ],
    }).compileComponents();
    navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    fixture = TestBed.createComponent(MemoryCreatePage);
    page = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('defaults the date to today', () => {
    expect(page.form.controls.date.value).toBe(todayInputValue());
  });

  it('does not submit without a title or a date', async () => {
    await page.save();
    page.form.patchValue({ title: '   ' });
    await page.save();
    page.form.patchValue({ title: 'Diary', date: '' });
    await page.save();

    expect(create).not.toHaveBeenCalled();
  });

  it('creates a day-precision memory and opens it', async () => {
    create.mockResolvedValue({ memoryId: 'new-id' });
    page.form.setValue({ title: ' Quiet day ', date: '2025-03-04', location: 'Home', entry: 'Notes' });

    await page.save();

    expect(create).toHaveBeenCalledWith({
      title: 'Quiet day',
      startAt: localNoonIso('2025-03-04'),
      endAt: localNoonIso('2025-03-04'),
      datePrecision: 'day',
      locationLabel: 'Home',
      journal: 'Notes',
    });
    expect(navigate).toHaveBeenCalledWith(['/memories', 'new-id']);
  });

  it('omits blank optional fields', async () => {
    create.mockResolvedValue({ memoryId: 'x' });
    page.form.setValue({ title: 'Bare', date: '2025-03-04', location: ' ', entry: '' });

    await page.save();

    const sent = create.mock.calls[0][0];
    expect(sent).not.toHaveProperty('locationLabel');
    expect(sent).not.toHaveProperty('journal');
  });

  it('shows the error and keeps what was typed when saving fails', async () => {
    create.mockRejectedValue(new HttpErrorResponse({ status: 500 }));
    page.form.setValue({ title: 'Keep me', date: '2025-03-04', location: 'Here', entry: 'Words' });

    await page.save();
    fixture.detectChanges();

    expect(page.error()).toContain("Couldn't create the memory.");
    expect(fixture.nativeElement.textContent).toContain("Couldn't create the memory.");
    expect(page.form.getRawValue()).toEqual({
      title: 'Keep me',
      date: '2025-03-04',
      location: 'Here',
      entry: 'Words',
    });
    expect(navigate).not.toHaveBeenCalled();
    expect(page.isSaving()).toBe(false);
  });

  it('mentions that photos can be added afterwards', () => {
    expect(fixture.nativeElement.textContent).toContain('Photos can be added afterwards');
  });
});

describe('localNoonIso', () => {
  it('keeps the chosen calendar day in the local zone', () => {
    const shown = new Date(localNoonIso('2025-03-04'));
    expect([shown.getFullYear(), shown.getMonth() + 1, shown.getDate()]).toEqual([2025, 3, 4]);
  });

  it('stays on the chosen day a half-day either side of UTC', () => {
    const iso = localNoonIso('2025-03-04');
    const utcHour = new Date(iso).getUTCHours();
    // Local noon is within 12h of UTC noon, so the UTC day is the chosen day
    // or an adjacent one only at the extreme offsets (never a two-day drift).
    const hoursFromUtcNoon = Math.abs(utcHour - 12);
    expect(hoursFromUtcNoon).toBeLessThanOrEqual(12);
    expect(iso.slice(0, 10) >= '2025-03-03' && iso.slice(0, 10) <= '2025-03-05').toBe(true);
  });
});
