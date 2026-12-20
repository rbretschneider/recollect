import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { AuthStateService } from '../../core/auth/auth-state.service';
import { MemoriesPage } from './memories-page';

const memory = (over: Record<string, unknown>) => ({
  id: 'm1',
  title: 'Diary day',
  startAt: '2025-03-04T12:00:00.000Z',
  endAt: '2025-03-04T12:00:00.000Z',
  coverAssetId: null,
  assetCount: 0,
  journalPreview: 'Dear diary',
  locationLabel: null,
  ...over,
});

describe('MemoriesPage', () => {
  let http: HttpTestingController;
  let fixture: ComponentFixture<MemoriesPage>;
  let permission: string;

  async function load(memories: unknown[]): Promise<HTMLElement> {
    fixture = TestBed.createComponent(MemoriesPage);
    fixture.detectChanges();
    http.expectOne('/api/v1/inbox').flush({ suggestions: [] });
    http.expectOne('/api/v1/memories').flush({ memories });
    await new Promise((resolve) => setTimeout(resolve, 0));
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  beforeEach(() => {
    permission = 'write';
    TestBed.configureTestingModule({
      imports: [MemoriesPage],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        { provide: AuthStateService, useValue: { user: () => ({ permission }) } },
      ],
    });
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    fixture?.destroy();
    http.match(() => true);
  });

  const newLink = (el: HTMLElement) => el.querySelector('a[href="/memories/new"]');

  it('offers New memory when the list is populated', async () => {
    expect(newLink(await load([memory({})]))).not.toBeNull();
  });

  it('offers New memory in the empty state', async () => {
    const el = await load([]);
    expect(el.querySelector('.empty a[href="/memories/new"]')).not.toBeNull();
  });

  it('hides New memory without write permission', async () => {
    permission = 'read';
    expect(newLink(await load([memory({})]))).toBeNull();
  });

  it('shows no photo count for a photo-less memory', async () => {
    const el = await load([memory({})]);
    expect(el.textContent).toContain('Diary day');
    expect(el.textContent).not.toMatch(/\b0 photos/);
    expect(el.querySelector('.cover.placeholder')).not.toBeNull();
  });

  it('still shows the count when there are photos', async () => {
    expect((await load([memory({ assetCount: 3 })])).textContent).toContain('3 photos');
  });
});
