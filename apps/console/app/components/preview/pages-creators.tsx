'use client';

import type { CSSProperties } from 'react';

import { HOOKS, MENTIONS, PLATFORM_HUE, PLATFORM_NAMES, RANKED, TOP, TRACKING, TRENDS, compact, type Platform } from './creators-data';
import { Btn, Decision, PageHead, Panel, Pill, Seg, useUi } from './ui';

function PlatformTag({ platform }: { platform: Platform }) {
    return (
        <span className="ap-plat" style={{ '--plat': PLATFORM_HUE[platform] } as CSSProperties}>
            {PLATFORM_NAMES[platform]}
        </span>
    );
}

function ScoreRing({ score, size = 40 }: { score: number; size?: number }) {
    const stroke = 4;
    const radius = (size - stroke) / 2;
    const around = 2 * Math.PI * radius;
    const hue = score >= 70 ? '#3fae6a' : score >= 50 ? '#e0a23a' : '#e0564c';
    return (
        <span className="ap-ring-score" style={{ width: size, height: size }} aria-label={`Score ${score} of 100`}>
            <svg width={size} height={size} aria-hidden="true">
                <circle cx={size / 2} cy={size / 2} r={radius} fill="none" stroke="var(--a-wash-2)" strokeWidth={stroke} />
                <circle cx={size / 2} cy={size / 2} r={radius} fill="none" stroke={hue} strokeWidth={stroke} strokeLinecap="round" strokeDasharray={`${(score / 100) * around} ${around}`} />
            </svg>
            <b>{score}</b>
        </span>
    );
}

function CreatorsView() {
    const ui = useUi();
    const chosen = RANKED.find((each) => each.creator.id === ui.picks['creator-pick']) ?? TOP;
    const { creator } = chosen;
    return (
        <div className="ap-split ap-split--wide">
            <ul className="ap-list">
                {RANKED.map((each) => (
                    <li key={each.creator.id}>
                        <button type="button" className={each === chosen ? 'ap-item ap-item--tight is-on' : 'ap-item ap-item--tight'} onClick={() => ui.pick('creator-pick', each.creator.id)}>
                            <img className="ap-cr-face" src={`/avatars/agent-${each.creator.avatar}.webp`} alt="" width={32} height={32} loading="lazy" decoding="async" />
                            <span className="ap-row-words">
                                <b>{each.creator.name}</b>
                                <small>
                                    {each.creator.handle} · {each.creator.topic}
                                </small>
                            </span>
                            <span className="ap-cr-num">
                                <b>{compact(each.creator.followers)}</b>
                                <small>followers</small>
                            </span>
                            <ScoreRing score={each.total} />
                        </button>
                    </li>
                ))}
            </ul>
            <Panel className="ap-cr-detail">
                <div className="ap-cr-who">
                    <img className="ap-cr-face" src={`/avatars/agent-${creator.avatar}.webp`} alt="" width={40} height={40} loading="lazy" decoding="async" />
                    <span className="ap-row-words">
                        <b>{creator.name}</b>
                        <small>
                            <PlatformTag platform={creator.platform} /> {compact(creator.followers)} followers
                        </small>
                    </span>
                    <span className="ap-cr-total">
                        {chosen.total}
                        <small>of 100</small>
                    </span>
                </div>
                {chosen.parts.map((part) => (
                    <div key={part.label} className="ap-cr-part">
                        <span>
                            {part.label}
                            <i>
                                {part.points} / {part.of}
                            </i>
                        </span>
                        <span className="ap-cr-bar">
                            <span style={{ width: `${(part.points / part.of) * 100}%` }} />
                        </span>
                        <small>{part.why}</small>
                    </div>
                ))}
                <p className="ap-panel-note">{creator.commentNote}</p>
            </Panel>
        </div>
    );
}

function MentionsView() {
    const ui = useUi();
    return (
        <ul className="ap-list">
            {MENTIONS.map((mention) => (
                <li key={mention.id} className="ap-item ap-cr-mention">
                    <span className="ap-row-words">
                        <b>
                            {mention.author} <PlatformTag platform={mention.platform} />
                            <Pill tone={mention.sentiment === 'positive' ? 'ok' : mention.sentiment === 'negative' ? 'stop' : 'quiet'}>{mention.about === 'You' ? 'About you' : mention.about}</Pill>
                        </b>
                        <small>{mention.text}</small>
                        {mention.draftReply === undefined ? null : <small className="ap-cr-draft">Draft reply: {mention.draftReply}</small>}
                    </span>
                    {mention.draftReply === undefined ? (
                        <span className="ap-item-when">{mention.when}</span>
                    ) : (
                        <Decision id={`reply-${mention.id}`}>
                            <Btn onPress={() => ui.decide(`reply-${mention.id}`, `Replied to ${mention.author}`)}>Send reply</Btn>
                        </Decision>
                    )}
                </li>
            ))}
        </ul>
    );
}

function TrendsView() {
    return (
        <ul className="ap-list">
            {TRENDS.map((trend) => (
                <li key={trend.id} className="ap-item">
                    <span className="ap-row-words">
                        <b>
                            {trend.title} <PlatformTag platform={trend.platform} />
                        </b>
                        <small>{trend.why}</small>
                    </span>
                    <span className="ap-cr-num">
                        <b>{trend.multiple === null ? compact(trend.volume) : `${trend.multiple}x`}</b>
                        <small>{trend.multiple === null ? 'posts and views' : 'usual views'}</small>
                    </span>
                </li>
            ))}
        </ul>
    );
}

function HooksView() {
    return (
        <ul className="ap-list">
            {HOOKS.map((hook) => (
                <li key={hook.id} className="ap-item">
                    <span className="ap-row-words">
                        <b>“{hook.line}”</b>
                        <small>
                            {hook.creator} · <PlatformTag platform={hook.platform} /> · {hook.type}
                        </small>
                    </span>
                    <span className="ap-cr-num">
                        <b>{Math.round((hook.views / hook.creatorMedian) * 10) / 10}x</b>
                        <small>{compact(hook.views)} views</small>
                    </span>
                </li>
            ))}
        </ul>
    );
}

const LEADS: Record<string, string> = {
    creators: `Creators in ${TRACKING.topic}, scored on their own public numbers. Pick one to see why.`,
    mentions: `Who is talking about you and about ${TRACKING.competitors.join(', ')}. Replies wait for your yes.`,
    trends: 'What is rising in your corner today, and a line from your agent on why each one fits you.',
    hooks: 'Opening lines of posts that reached far more people than their creator usually does.',
};

export function CreatorsPage() {
    const ui = useUi();
    const view = ui.picks.creators ?? 'creators';
    const top = TOP;
    return (
        <>
            <PageHead page="creators">
                <Seg
                    group="creators"
                    options={[
                        { value: 'creators', label: 'Creators' },
                        { value: 'mentions', label: 'Mentions' },
                        { value: 'trends', label: 'Trends' },
                        { value: 'hooks', label: 'Hooks' },
                    ]}
                />
                <Pill tone="wait">Sample data</Pill>
                <Btn kind="main" onPress={() => ui.tell(`Your agent searched ${RANKED.length} creators. Best fit: ${top.creator.name}, ${top.total} of 100.`)}>
                    Watch your agent find them
                </Btn>
            </PageHead>
            <p className="ap-panel-note">
                {LEADS[view]} These are made-up examples; your own appear once a social data source is connected.
            </p>
            {view === 'mentions' ? <MentionsView /> : view === 'trends' ? <TrendsView /> : view === 'hooks' ? <HooksView /> : <CreatorsView />}
        </>
    );
}
