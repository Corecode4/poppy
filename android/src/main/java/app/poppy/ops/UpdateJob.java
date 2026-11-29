package app.poppy.ops;

import android.app.job.JobParameters;
import android.app.job.JobService;

public final class UpdateJob extends JobService {
    private volatile JobParameters active;
    @Override public boolean onStartJob(JobParameters job) {
        active = job;
        AndroidUpdates.io.execute(() -> {
            boolean checked = AndroidUpdates.check(this);
            if (active != job) return;
            if (checked) AndroidUpdates.install(this, AndroidUpdates.prefs(this).getInt("ready", 0), true);
            if (active == job) jobFinished(job, !checked);
        });
        return true;
    }
    @Override public boolean onStopJob(JobParameters job) { active = null; return true; }
}
